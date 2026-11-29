
import { createClient } from "@libsql/client";
import {
    createHash,
    randomUUID,
    randomBytes,
    createCipheriv,
    createDecipheriv
} from "node:crypto";

function getDatabase() {
    return createClient({
        url: process.env.TURSO_DATABASE_URL,
        authToken: process.env.TURSO_AUTH_TOKEN
    });
}

function hash(value) {
    return createHash("sha256").update(value).digest("hex");
}

// Encryption key is read from Vercel Environment Variables.
function getEncryptionKey() {
    const secret = process.env.STUDENT_CODE_ENCRYPTION_KEY;

    if (!secret || secret.length < 32) {
        throw new Error("STUDENT_CODE_ENCRYPTION_KEY is missing or too short.");
    }

    return createHash("sha256").update(secret).digest();
}

function encryptCode(code) {
    const iv = randomBytes(12);
    const cipher = createCipheriv(
        "aes-256-gcm",
        getEncryptionKey(),
        iv
    );

    const encrypted = Buffer.concat([
        cipher.update(code, "utf8"),
        cipher.final()
    ]);

    const tag = cipher.getAuthTag();

    return [
        iv.toString("base64"),
        tag.toString("base64"),
        encrypted.toString("base64")
    ].join(".");
}

function decryptCode(value) {
    if (!value) return null;

    try {
        const [ivPart, tagPart, encryptedPart] = value.split(".");

        const decipher = createDecipheriv(
            "aes-256-gcm",
            getEncryptionKey(),
            Buffer.from(ivPart, "base64")
        );

        decipher.setAuthTag(Buffer.from(tagPart, "base64"));

        const decrypted = Buffer.concat([
            decipher.update(Buffer.from(encryptedPart, "base64")),
            decipher.final()
        ]);

        return decrypted.toString("utf8");

    } catch (error) {
        console.error("Student code decryption error:", error);
        return null;
    }
}

function getCookie(req, name) {
    const cookies = req.headers.cookie || "";

    const item = cookies
        .split(";")
        .map(cookie => cookie.trim())
        .find(cookie => cookie.startsWith(name + "="));

    return item
        ? decodeURIComponent(item.substring(name.length + 1))
        : null;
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
    res.setHeader("Cache-Control", "no-store, private");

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

        // LIST STUDENTS WITH FULL DECRYPTED CODES
        if (req.method === "GET") {
            const result = await db.execute(`
                SELECT
                    id,
                    full_name,
                    code_hint,
                    student_code_encrypted,
                    is_active,
                    current_cycle,
                    created_at
                FROM exam_students
                ORDER BY created_at DESC
            `);

            const students = result.rows.map(student => ({
                id: student.id,
                full_name: student.full_name,
                code_hint: student.code_hint,
                code: decryptCode(student.student_code_encrypted),
                is_active: student.is_active,
                current_cycle: student.current_cycle,
                created_at: student.created_at
            }));

            return res.status(200).json({
                success: true,
                students
            });
        }

        const body = req.body || {};

        // REGENERATE CODE FOR AN EXISTING STUDENT
        if (body.action === "regenerate") {
            const studentId = body.studentId;

            if (
                typeof studentId !== "string" ||
                !studentId.trim()
            ) {
                return res.status(400).json({
                    success: false,
                    message: "Student ID is required."
                });
            }

            const existing = await db.execute({
                sql: `
                    SELECT id, full_name
                    FROM exam_students
                    WHERE id = ?
                    LIMIT 1
                `,
                args: [studentId]
            });

            if (existing.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: "Student not found."
                });
            }

            const studentCode = generateStudentCode();

            await db.execute({
                sql: `
                    UPDATE exam_students
                    SET
                        student_code_hash = ?,
                        student_code_encrypted = ?,
                        code_hint = ?
                    WHERE id = ?
                `,
                args: [
                    hash(studentCode),
                    encryptCode(studentCode),
                    studentCode.slice(-4),
                    studentId
                ]
            });

            return res.status(200).json({
                success: true,
                message: "Student code regenerated successfully.",
                student: {
                    id: studentId,
                    fullName: existing.rows[0].full_name,
                    code: studentCode
                }
            });
        }

        // CREATE NEW STUDENT
        const { fullName } = body;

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
                    student_code_encrypted,
                    code_hint,
                    is_active,
                    current_cycle
                )
                VALUES (?, ?, ?, ?, ?, 1, 1)
            `,
            args: [
                studentId,
                fullName.trim(),
                hash(studentCode),
                encryptCode(studentCode),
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
