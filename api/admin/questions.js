
import { createClient } from "@libsql/client";
import { createHash } from "node:crypto";

function getDatabase() {
    return createClient({
        url: process.env.TURSO_DATABASE_URL,
        authToken: process.env.TURSO_AUTH_TOKEN
    });
}

async function verifyAdmin(req) {
    try {
        const cookies = req.headers.cookie || "";

        const sessionCookie = cookies
            .split(";")
            .map(c => c.trim())
            .find(c => c.startsWith("admin_session="));

        if (!sessionCookie) return false;

        const token = decodeURIComponent(
            sessionCookie.substring("admin_session=".length)
        );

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
    } catch (error) {
        console.error("Admin verification error:", error);
        return false;
    }
}

export default async function handler(req, res) {
    try {
        if (!await verifyAdmin(req)) {
            return res.status(401).json({
                success: false,
                message: "Admin authentication required."
            });
        }

        const db = getDatabase();

        // GET ALL QUESTIONS
        if (req.method === "GET") {
            const result = await db.execute(`
                SELECT
                    q.id,
                    q.document_id,
                    q.question_text,
                    q.options_json,
                    q.correct_answer,
                    q.explanation,
                    q.source_page,
                    q.status,
                    q.created_at,
                    d.filename
                FROM exam_questions q
                LEFT JOIN exam_documents d
                    ON d.id = q.document_id
                ORDER BY q.created_at DESC
            `);

            const questions = result.rows.map(row => {
                let options = {};

                try {
                    options = JSON.parse(row.options_json || "{}");
                } catch {
                    options = {};
                }

                return {
                    id: row.id,
                    document_id: row.document_id,
                    question_text: row.question_text,
                    options,
                    correct_answer: row.correct_answer,
                    explanation: row.explanation,
                    source_page: row.source_page,
                    status: row.status,
                    created_at: row.created_at,
                    filename: row.filename
                };
            });

            return res.status(200).json({
                success: true,
                questions
            });
        }

        // UPDATE, APPROVE OR REJECT
        if (req.method === "PATCH") {
            const {
                id,
                action,
                question_text,
                options,
                correct_answer,
                explanation
            } = req.body || {};

            if (!id || typeof id !== "string") {
                return res.status(400).json({
                    success: false,
                    message: "Question ID is required."
                });
            }

            const existing = await db.execute({
                sql: "SELECT id FROM exam_questions WHERE id = ?",
                args: [id]
            });

            if (existing.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: "Question not found."
                });
            }

            if (action === "reject") {
                await db.execute({
                    sql: `UPDATE exam_questions
                          SET status = 'rejected'
                          WHERE id = ?`,
                    args: [id]
                });

                return res.status(200).json({
                    success: true,
                    message: "Question rejected."
                });
            }

            if (
                action !== "update" &&
                action !== "approve"
            ) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid action."
                });
            }

            if (
                typeof question_text !== "string" ||
                !question_text.trim() ||
                !options ||
                typeof options !== "object" ||
                Array.isArray(options)
            ) {
                return res.status(400).json({
                    success: false,
                    message: "Question text and answer options are required."
                });
            }

            const cleanOptions = {};

            for (const key of ["A", "B", "C", "D"]) {
                if (
                    typeof options[key] === "string" &&
                    options[key].trim()
                ) {
                    cleanOptions[key] = options[key].trim();
                }
            }

            if (Object.keys(cleanOptions).length < 2) {
                return res.status(400).json({
                    success: false,
                    message: "At least two answer options are required."
                });
            }

            const answer =
                correct_answer === null ||
                correct_answer === ""
                    ? null
                    : correct_answer;

            if (
                answer !== null &&
                (
                    !["A", "B", "C", "D"].includes(answer) ||
                    !cleanOptions[answer]
                )
            ) {
                return res.status(400).json({
                    success: false,
                    message: "Correct answer is invalid."
                });
            }

            if (
                action === "approve" &&
                answer === null
            ) {
                return res.status(400).json({
                    success: false,
                    message: "Set the correct answer before approving."
                });
            }

            const newStatus =
                action === "approve" ? "approved" : "pending";

            await db.execute({
                sql: `UPDATE exam_questions
                      SET question_text = ?,
                          options_json = ?,
                          correct_answer = ?,
                          explanation = ?,
                          status = ?
                      WHERE id = ?`,
                args: [
                    question_text.trim(),
                    JSON.stringify(cleanOptions),
                    answer,
                    typeof explanation === "string"
                        ? explanation.trim()
                        : null,
                    newStatus,
                    id
                ]
            });

            return res.status(200).json({
                success: true,
                message: action === "approve"
                    ? "Question approved successfully."
                    : "Question updated successfully."
            });
        }

        return res.status(405).json({
            success: false,
            message: "Method not allowed."
        });

    } catch (error) {
        console.error("Question management error:", error);

        return res.status(500).json({
            success: false,
            message: "Question management failed."
        });
    }
}
