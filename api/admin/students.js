
import { createClient } from "@libsql/client";
import { createHash, randomUUID, randomBytes } from "node:crypto";

function getDatabase() {
    return createClient({
        url: process.env.TURSO_DATABASE_URL,
        authToken: process.env.TURSO_AUTH_TOKEN
    });
}

function hash(value) {
    return createHash("sha256").update(value).digest("hex");
}

function getCookie(req, name) {
    const cookies = req.headers.cookie || "";

    const item = cookies
        .split(";")
        .map(cookie => cookie.trim())
        .find(cookie => cookie.startsWith(name + "="));

    return item ? decodeURIComponent(item.substring(name.length + 1)) : null;
}

async function verifyAdmin(req, db) {
    const token = getCookie(req, "admin_session");

    if (!token) return false;

    const tokenHash = hash(token);

    const result = await db.execute({
        sql: `
            SELECT token_hash
            FROM admin_sessions
            WHERE token_hash = ?
            AND expires_at > ?
            LIMIT 1
        `,
        args: [tokenHash, new Date().toISOString()]
    });

    return result.rows.length > 0;
}

function generateStudentCode() {
    const first = randomBytes(3).toString("hex").toUpperCase();
    const second = randomBytes(3).toString("hex").toUpperCase();

    return `MENYA-${first}-${second}`;
}

export default async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");

    if (!["GET", "POST"].includes(req.method)) {
        return res.status(405).json({
            success: false,
            message: "Method not allowed"
        });
    }

    try {
        const db = getDatabase();

        const isAdmin = await verifyAdmin(req, db);

        if (!isAdmin) {
            return res.status(401).json({
                success: false,
                message: "Admin authentication required"
            });
        }

        // LIST STUDENTS
        if (req.method === "GET") {
            const result = await db.execute(`
                SELECT
                    id,
                    full_name,
                    code_hint,
                    is_active,
                    current_cycle,
                    created_at
                FROM exam_students
                ORDER BY created_at DESC
            `);

            return res.status(200).json({
                success: true,
                students: result.rows
            });
        }

        // CREATE STUDENT
        const { fullName } = req.body || {};

        if (
            typeof fullName !== "string" ||
            fullName.trim().length < 2 ||
            fullName.trim().length > 100
        ) {
            return res.status(400).json({
                success: false,
                message: "Enter a valid student name."
            });
        }

        const studentCode = generateStudentCode();
        const studentId = randomUUID();

        await db.execute({
            sql: `
                INSERT INTO exam_students (
                    id,
                    full_name,
                    student_code_hash,
                    code_hint,
                    is_active,
                    current_cycle
                )
                VALUES (?, ?, ?, ?, 1, 1)
            `,
            args: [
                studentId,
                fullName.trim(),
                hash(studentCode),
                studentCode.slice(-4)
            ]
        });

        return res.status(201).json({
            success: true,
            message: "Student created successfully.",
            student: {
                id: studentId,
                fullName: fullName.trim(),
                code: studentCode
            }
        });

    } catch (error) {
        console.error("Student API error:", error);

        return res.status(500).json({
            success: false,
            message: "Server error while processing student request."
        });
    }
}
