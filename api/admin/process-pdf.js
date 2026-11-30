
import { createClient } from "@libsql/client";
import { randomUUID } from "node:crypto";

function getDatabase() {
    return createClient({
        url: process.env.TURSO_DATABASE_URL,
        authToken: process.env.TURSO_AUTH_TOKEN
    });
}

async function verifyAdmin(req) {
    const cookies = req.headers.cookie || "";

    const sessionCookie = cookies
        .split(";")
        .map(c => c.trim())
        .find(c => c.startsWith("admin_session="));

    if (!sessionCookie) return false;

    const token = decodeURIComponent(
        sessionCookie.substring("admin_session=".length)
    );

    const { createHash } = await import("node:crypto");

    const tokenHash = createHash("sha256")
        .update(token)
        .digest("hex");

    const db = getDatabase();

    const result = await db.execute({
        sql: `SELECT id FROM admin_sessions
              WHERE token_hash = ?
              AND expires_at > ?`,
        args: [tokenHash, new Date().toISOString()]
    });

    return result.rows.length > 0;
}

async function uploadToGemini(pdfBuffer, filename) {
    const apiKey = process.env.GEMINI_API_KEY;

    const startResponse = await fetch(
        `https://generativelanguage.googleapis.com/upload/v1beta/files?key=${encodeURIComponent(apiKey)}`,
        {
            method: "POST",
            headers: {
                "X-Goog-Upload-Protocol": "resumable",
                "X-Goog-Upload-Command": "start",
                "X-Goog-Upload-Header-Content-Length":
                    String(pdfBuffer.length),
                "X-Goog-Upload-Header-Content-Type":
                    "application/pdf",
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                file: {
                    display_name: filename
                }
            })
        }
    );

    if (!startResponse.ok) {
        throw new Error(
            "Gemini upload initialization failed: " +
            await startResponse.text()
        );
    }

    const uploadUrl =
        startResponse.headers.get("x-goog-upload-url");

    if (!uploadUrl) {
        throw new Error("Gemini did not return an upload URL.");
    }

    const uploadResponse = await fetch(uploadUrl, {
        method: "POST",
        headers: {
            "X-Goog-Upload-Offset": "0",
            "X-Goog-Upload-Command": "upload, finalize",
            "Content-Length": String(pdfBuffer.length)
        },
        body: pdfBuffer
    });

    if (!uploadResponse.ok) {
        throw new Error(
            "Gemini PDF upload failed: " +
            await uploadResponse.text()
        );
    }

    const uploadData = await uploadResponse.json();

    if (!uploadData.file?.uri) {
        throw new Error("Gemini file URI was not returned.");
    }

    return uploadData.file;
}

function parseGeminiJSON(rawText) {
    if (!rawText || typeof rawText !== "string") {
        throw new Error("Gemini returned an empty response.");
    }

    let text = rawText.trim();

    // Remove Markdown code fences if present.
    text = text
        .replace(/^```json\s*/i, "")
        .replace(/^```\s*/i, "")
        .replace(/\s*```$/, "")
        .trim();

    // Extract the JSON object if extra text surrounds it.
    const firstBrace = text.indexOf("{");
    const lastBrace = text.lastIndexOf("}");

    if (firstBrace !== -1 && lastBrace > firstBrace) {
        text = text.substring(firstBrace, lastBrace + 1);
    }

    try {
        return JSON.parse(text);
    } catch (error) {
        throw new Error(
            "Gemini returned incomplete or invalid JSON. " +
            "Please try a smaller PDF. Details: " +
            error.message
        );
    }
}

async function extractQuestions(geminiFile) {
    const apiKey = process.env.GEMINI_API_KEY;

    const prompt = `
You are an expert assistant for Rwanda driving examination documents.

Read the supplied PDF carefully and extract genuine examination questions.

For every question provide:
- Complete question text.
- All available answer options.
- Correct answer only when supported by the PDF.
- Explanation based on the PDF.
- Source page number.

IMPORTANT:
- Do not invent questions.
- Do not invent options.
- Do not guess correct answers.
- Use null if the correct answer is not clear.
- Preserve the original meaning.
- Support Kinyarwanda, English and French.
- Do not create duplicate questions.
- Extract as many genuine questions as possible.
- Return ONLY JSON matching the required response schema.
`;

    const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                contents: [{
                    role: "user",
                    parts: [
                        {
                            file_data: {
                                mime_type: "application/pdf",
                                file_uri: geminiFile.uri
                            }
                        },
                        {
                            text: prompt
                        }
                    ]
                }],
                generationConfig: {
                    temperature: 0.1,
                    maxOutputTokens: 16384,
                    responseMimeType: "application/json",
                    responseSchema: {
                        type: "OBJECT",
                        properties: {
                            questions: {
                                type: "ARRAY",
                                items: {
                                    type: "OBJECT",
                                    properties: {
                                        question: {
                                            type: "STRING"
                                        },
                                        options: {
                                            type: "OBJECT",
                                            properties: {
                                                A: { type: "STRING" },
                                                B: { type: "STRING" },
                                                C: { type: "STRING" },
                                                D: { type: "STRING" }
                                            }
                                        },
                                        correct_answer: {
                                            type: "STRING",
                                            nullable: true
                                        },
                                        explanation: {
                                            type: "STRING",
                                            nullable: true
                                        },
                                        source_page: {
                                            type: "INTEGER",
                                            nullable: true
                                        }
                                    },
                                    required: [
                                        "question",
                                        "options",
                                        "correct_answer",
                                        "explanation",
                                        "source_page"
                                    ]
                                }
                            }
                        },
                        required: ["questions"]
                    }
                }
            })
        }
    );

    if (!response.ok) {
        throw new Error(
            "Gemini question extraction failed: " +
            await response.text()
        );
    }

    const data = await response.json();

    const candidate = data.candidates?.[0];

    if (!candidate) {
        throw new Error(
            "Gemini returned no candidate. " +
            JSON.stringify(data.promptFeedback || {})
        );
    }

    if (candidate.finishReason === "MAX_TOKENS") {
        throw new Error(
            "Gemini response was too long and was truncated. " +
            "Please upload a smaller PDF or divide the document into parts."
        );
    }

    const text = candidate.content?.parts
        ?.map(part => part.text || "")
        .join("");

    if (!text) {
        throw new Error(
            "Gemini returned no question text. Finish reason: " +
            (candidate.finishReason || "unknown")
        );
    }

    const parsed = parseGeminiJSON(text);

    if (!Array.isArray(parsed.questions)) {
        throw new Error(
            "Gemini response does not contain a valid questions array."
        );
    }

    return parsed.questions;
}

export default async function handler(req, res) {
    if (req.method !== "POST") {
        return res.status(405).json({
            message: "Method not allowed."
        });
    }

    let documentId = null;
    let db = null;

    try {
        if (!await verifyAdmin(req)) {
            return res.status(401).json({
                message: "Admin authentication required."
            });
        }

        if (
            !process.env.TURSO_DATABASE_URL ||
            !process.env.TURSO_AUTH_TOKEN ||
            !process.env.BLOB_READ_WRITE_TOKEN ||
            !process.env.GEMINI_API_KEY
        ) {
            return res.status(500).json({
                message: "Required server environment variables are missing."
            });
        }

        const { blobUrl } = req.body || {};

        if (!blobUrl || typeof blobUrl !== "string") {
            return res.status(400).json({
                message: "PDF blob URL is required."
            });
        }

        db = getDatabase();

        const documentResult = await db.execute({
            sql: `SELECT id, filename, blob_url
                  FROM exam_documents
                  WHERE blob_url = ?`,
            args: [blobUrl]
        });

        if (documentResult.rows.length === 0) {
            return res.status(404).json({
                message: "Uploaded PDF was not found in the database."
            });
        }

        const document = documentResult.rows[0];
        documentId = document.id;

        await db.execute({
            sql: `UPDATE exam_documents
                  SET status = 'processing'
                  WHERE id = ?`,
            args: [documentId]
        });

        const pdfResponse = await fetch(document.blob_url, {
            headers: {
                Authorization:
                    `Bearer ${process.env.BLOB_READ_WRITE_TOKEN}`
            }
        });

        if (!pdfResponse.ok) {
            throw new Error(
                "Could not download PDF from Vercel Blob."
            );
        }

        const pdfBuffer = Buffer.from(
            await pdfResponse.arrayBuffer()
        );

        if (pdfBuffer.length > 20 * 1024 * 1024) {
            throw new Error("PDF exceeds the 20 MB limit.");
        }

        const geminiFile = await uploadToGemini(
            pdfBuffer,
            document.filename
        );

        const questions = await extractQuestions(geminiFile);

        let savedCount = 0;

        for (const item of questions) {
            if (
                !item.question ||
                typeof item.question !== "string" ||
                !item.options ||
                typeof item.options !== "object" ||
                Array.isArray(item.options)
            ) {
                continue;
            }

            const options = {};

            for (const key of ["A", "B", "C", "D"]) {
                if (
                    item.options[key] !== undefined &&
                    item.options[key] !== null &&
                    String(item.options[key]).trim()
                ) {
                    options[key] = String(item.options[key]).trim();
                }
            }

            if (Object.keys(options).length < 2) {
                continue;
            }

            const answer = ["A", "B", "C", "D"].includes(
                item.correct_answer
            ) && options[item.correct_answer]
                ? item.correct_answer
                : null;

            await db.execute({
                sql: `INSERT INTO exam_questions
                      (
                        id,
                        document_id,
                        question_text,
                        options_json,
                        correct_answer,
                        explanation,
                        source_page,
                        status
                      )
                      VALUES (?, ?, ?, ?, ?, ?, ?, 'approved')`,
                args: [
                    randomUUID(),
                    documentId,
                    item.question.trim(),
                    JSON.stringify(options),
                    answer,
                    item.explanation
                        ? String(item.explanation)
                        : null,
                    Number.isInteger(item.source_page)
                        ? item.source_page
                        : null
                ]
            });

            savedCount++;
        }

        await db.execute({
            sql: `UPDATE exam_documents
                  SET status = 'processed'
                  WHERE id = ?`,
            args: [documentId]
        });

        return res.status(200).json({
            success: true,
            message:
                "PDF processed successfully. All extracted questions are approved.",
            documentId,
            extractedQuestions: savedCount,
            status: "approved"
        });

    } catch (error) {
        console.error("PDF processing error:", error);

        if (db && documentId) {
            try {
                await db.execute({
                    sql: `UPDATE exam_documents
                          SET status = 'failed'
                          WHERE id = ?`,
                    args: [documentId]
                });
            } catch (updateError) {
                console.error(
                    "Could not update document status:",
                    updateError
                );
            }
        }

        return res.status(500).json({
            success: false,
            message: error.message || "PDF processing failed."
        });
    }
}
