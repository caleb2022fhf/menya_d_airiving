
import { createClient } from "@libsql/client";
import { createHash, randomUUID } from "node:crypto";

function getDatabase() {
    return createClient({
        url: process.env.TURSO_DATABASE_URL,
        authToken: process.env.TURSO_AUTH_TOKEN
    });
}

function getCookie(req, name) {
    const cookies = req.headers.cookie || "";

    const item = cookies
        .split(";")
        .map(cookie => cookie.trim())
        .find(cookie => cookie.startsWith(name + "="));

    if (!item) return null;

    return decodeURIComponent(item.substring(name.length + 1));
}

async function verifyAdmin(req, db) {
    const token = getCookie(req, "admin_session");

    if (!token) return false;

    const tokenHash = createHash("sha256")
        .update(token)
        .digest("hex");

    const result = await db.execute({
        sql: `
            SELECT id
            FROM admin_sessions
            WHERE token_hash = ?
            AND expires_at > ?
            LIMIT 1
        `,
        args: [tokenHash, new Date().toISOString()]
    });

    return result.rows.length > 0;
}

function send(res, status, data) {
    return res.status(status).json(data);
}

export default async function handler(req, res) {
    let db;

    try {
        db = getDatabase();

        const authenticated = await verifyAdmin(req, db);

        if (!authenticated) {
            return send(res, 401, {
                success: false,
                message: "Administrator authentication required."
            });
        }

        // GET: LIST EXAMINATIONS AND APPROVED QUESTION COUNT

        if (req.method === "GET") {
            const [examsResult, countResult] = await Promise.all([
                db.execute(`
                    SELECT *
                    FROM exams
                    ORDER BY created_at DESC
                `),

                db.execute(`
                    SELECT COUNT(*) AS total
                    FROM exam_questions
                    WHERE status = 'approved'
                `)
            ]);

            return send(res, 200, {
                success: true,
                approvedQuestions: Number(countResult.rows[0].total),
                exams: examsResult.rows
            });
        }

        // POST: CREATE OR PUBLISH AN EXAMINATION

        if (req.method === "POST") {
            const body = req.body || {};
            const action = body.action;

            // CREATE NEW EXAMINATION

            if (action === "create") {
                const title = String(body.title || "").trim();
                const description = String(body.description || "").trim();

                if (!title) {
                    return send(res, 400, {
                        success: false,
                        message: "Examination title is required."
                    });
                }

                const id = randomUUID();

                await db.execute({
                    sql: `
                        INSERT INTO exams (
                            id,
                            title,
                            description,
                            questions_per_exam,
                            duration_minutes,
                            seconds_per_question,
                            status
                        )
                        VALUES (?, ?, ?, 20, 20, 60, 'draft')
                    `,
                    args: [id, title, description]
                });

                return send(res, 201, {
                    success: true,
                    message: "Examination created successfully.",
                    examId: id
                });
            }

            // PUBLISH EXISTING EXAMINATION

            if (action === "publish") {
                const examId = String(body.examId || "").trim();

                if (!examId) {
                    return send(res, 400, {
                        success: false,
                        message: "Examination ID is required."
                    });
                }

                const examResult = await db.execute({
                    sql: `
                        SELECT id, status
                        FROM exams
                        WHERE id = ?
                        LIMIT 1
                    `,
                    args: [examId]
                });

                if (examResult.rows.length === 0) {
                    return send(res, 404, {
                        success: false,
                        message: "Examination not found."
                    });
                }

                const countResult = await db.execute(`
                    SELECT COUNT(*) AS total
                    FROM exam_questions
                    WHERE status = 'approved'
                `);

                const approvedCount = Number(countResult.rows[0].total);

                if (approvedCount < 20) {
                    return send(res, 400, {
                        success: false,
                        message: `You need at least 20 approved questions. Currently available: ${approvedCount}.`
                    });
                }

                await db.execute({
                    sql: `
                        UPDATE exams
                        SET status = 'published',
                            published_at = CURRENT_TIMESTAMP
                        WHERE id = ?
                    `,
                    args: [examId]
                });

                return send(res, 200, {
                    success: true,
                    message: "Examination published successfully."
                });
            }

            return send(res, 400, {
                success: false,
                message: "Invalid action."
            });
        }

        res.setHeader("Allow", "GET, POST");

        return send(res, 405, {
            success: false,
            message: "Method not allowed."
        });

    } catch (error) {
        console.error("Admin exams API error:", error);

        return send(res, 500, {
            success: false,
            message: "Server error while managing examinations."
        });
    }
}
