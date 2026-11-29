
import { createClient } from "@libsql/client";
import {
    createHash,
    randomBytes,
    randomUUID
} from "node:crypto";

function getDatabase() {
    return createClient({
        url: process.env.TURSO_DATABASE_URL,
        authToken: process.env.TURSO_AUTH_TOKEN
    });
}

function hash(value) {
    return createHash("sha256")
        .update(value)
        .digest("hex");
}

function createToken() {
    return randomBytes(32).toString("hex");
}

function normalize(value) {
    return String(value ?? "").trim().toLowerCase();
}

// FIX: Supports both JSON objects and JSON arrays.
function parseOptions(value) {
    try {
        const parsed =
            typeof value === "string"
                ? JSON.parse(value)
                : value;

        if (Array.isArray(parsed)) {
            return parsed;
        }

        if (parsed && typeof parsed === "object") {
            return Object.entries(parsed).map(([key, value]) => {
                const text =
                    typeof value === "string"
                        ? value
                        : String(
                            value?.text ??
                            value?.value ??
                            value?.label ??
                            ""
                        );

                return {
                    key,
                    value: text,
                    text,
                    label: `${key}. ${text}`
                };
            });
        }

        return [];
    } catch (error) {
        console.error("Options parsing error:", error);
        return [];
    }
}

function getOptionAliases(option) {
    if (typeof option === "string") {
        return [option];
    }

    return [
        option?.key,
        option?.value,
        option?.text,
        option?.label
    ]
        .filter(value => value !== undefined && value !== null)
        .map(String);
}

function getCorrectOption(options, correctAnswer) {
    const correct = normalize(correctAnswer);

    return options.find(option =>
        getOptionAliases(option).some(
            value => normalize(value) === correct
        )
    ) || null;
}

async function getStudent(req, db) {
    const authorization = req.headers.authorization || "";

    if (!authorization.startsWith("Bearer ")) {
        return null;
    }

    const token = authorization.slice(7).trim();

    if (!token) return null;

    const result = await db.execute({
        sql: `
            SELECT
                s.id,
                s.full_name,
                s.current_cycle,
                s.is_active
            FROM student_sessions ss
            JOIN exam_students s
                ON s.id = ss.student_id
            WHERE ss.token_hash = ?
              AND ss.expires_at > ?
              AND s.is_active = 1
            LIMIT 1
        `,
        args: [
            hash(token),
            new Date().toISOString()
        ]
    });

    return result.rows[0] || null;
}

async function loginStudent(db, code) {
    if (typeof code !== "string" || !code.trim()) {
        return {
            status: 400,
            body: {
                success: false,
                message: "Enter your student code."
            }
        };
    }

    const studentCode = code.trim().toUpperCase();

    const result = await db.execute({
        sql: `
            SELECT id, full_name, current_cycle
            FROM exam_students
            WHERE student_code_hash = ?
              AND is_active = 1
            LIMIT 1
        `,
        args: [hash(studentCode)]
    });

    const student = result.rows[0];

    if (!student) {
        return {
            status: 401,
            body: {
                success: false,
                message: "Invalid or inactive student code."
            }
        };
    }

    const token = createToken();

    const expiresAt = new Date(
        Date.now() + 12 * 60 * 60 * 1000
    ).toISOString();

    await db.execute({
        sql: `
            INSERT INTO student_sessions (
                id,
                student_id,
                token_hash,
                expires_at
            )
            VALUES (?, ?, ?, ?)
        `,
        args: [
            randomUUID(),
            student.id,
            hash(token),
            expiresAt
        ]
    });

    return {
        status: 200,
        body: {
            success: true,
            message: "Login successful.",
            token,
            expiresAt,
            student: {
                id: student.id,
                fullName: student.full_name,
                currentCycle: Number(student.current_cycle)
            }
        }
    };
}

async function getNextQuestion(db, student) {
    const studentId = student.id;
    let cycle = Number(student.current_cycle) || 1;

    const totalResult = await db.execute(`
        SELECT COUNT(*) AS total
        FROM exam_questions
        WHERE status = 'approved'
    `);

    const total = Number(totalResult.rows[0]?.total || 0);

    if (total === 0) {
        return {
            status: 404,
            body: {
                success: false,
                message: "No approved questions are available yet."
            }
        };
    }

    let questionResult = await db.execute({
        sql: `
            SELECT
                q.id,
                q.question_text,
                q.options_json,
                q.source_page
            FROM exam_questions q
            WHERE q.status = 'approved'
              AND NOT EXISTS (
                  SELECT 1
                  FROM exam_student_answers a
                  WHERE a.student_id = ?
                    AND a.question_id = q.id
                    AND a.cycle_number = ?
              )
            ORDER BY RANDOM()
            LIMIT 1
        `,
        args: [studentId, cycle]
    });

    let cycleStarted = false;

    if (questionResult.rows.length === 0) {
        cycle += 1;
        cycleStarted = true;

        await db.execute({
            sql: `
                UPDATE exam_students
                SET current_cycle = ?
                WHERE id = ?
            `,
            args: [cycle, studentId]
        });

        questionResult = await db.execute({
            sql: `
                SELECT
                    id,
                    question_text,
                    options_json,
                    source_page
                FROM exam_questions
                WHERE status = 'approved'
                ORDER BY RANDOM()
                LIMIT 1
            `
        });
    }

    const question = questionResult.rows[0];

    if (!question) {
        return {
            status: 404,
            body: {
                success: false,
                message: "No question could be loaded."
            }
        };
    }

    const options = parseOptions(question.options_json);

    if (options.length === 0) {
        console.error(
            "Question has no readable options:",
            question.id,
            question.options_json
        );

        return {
            status: 422,
            body: {
                success: false,
                message: "This question has no readable options. Please contact the administrator."
            }
        };
    }

    const progressResult = await db.execute({
        sql: `
            SELECT COUNT(*) AS completed
            FROM exam_student_answers
            WHERE student_id = ?
              AND cycle_number = ?
        `,
        args: [studentId, cycle]
    });

    return {
        status: 200,
        body: {
            success: true,
            cycle,
            cycleStarted,
            progress: {
                completed: Number(
                    progressResult.rows[0]?.completed || 0
                ),
                total
            },
            question: {
                id: question.id,
                text: question.question_text,
                options,
                sourcePage: question.source_page
            }
        }
    };
}

async function submitAnswer(db, student, body) {
    const questionId = body.questionId;
    const selectedAnswer = body.selectedAnswer;

    if (
        typeof questionId !== "string" ||
        !questionId.trim() ||
        (
            typeof selectedAnswer !== "string" &&
            typeof selectedAnswer !== "number"
        )
    ) {
        return {
            status: 400,
            body: {
                success: false,
                message: "Question and answer are required."
            }
        };
    }

    const cycle = Number(student.current_cycle) || 1;

    const questionResult = await db.execute({
        sql: `
            SELECT
                id,
                options_json,
                correct_answer,
                explanation
            FROM exam_questions
            WHERE id = ?
              AND status = 'approved'
            LIMIT 1
        `,
        args: [questionId]
    });

    const question = questionResult.rows[0];

    if (!question) {
        return {
            status: 404,
            body: {
                success: false,
                message: "Question not found."
            }
        };
    }

    const options = parseOptions(question.options_json);

    if (options.length === 0) {
        return {
            status: 422,
            body: {
                success: false,
                message: "Question options are not available."
            }
        };
    }

    const answer = String(selectedAnswer).trim();

    const selectedOption = options.find(option =>
        getOptionAliases(option).some(
            value => normalize(value) === normalize(answer)
        )
    );

    if (!selectedOption) {
        return {
            status: 400,
            body: {
                success: false,
                message: "Please select a valid answer option."
            }
        };
    }

    const previous = await db.execute({
        sql: `
            SELECT id
            FROM exam_student_answers
            WHERE student_id = ?
              AND question_id = ?
              AND cycle_number = ?
            LIMIT 1
        `,
        args: [student.id, questionId, cycle]
    });

    if (previous.rows.length > 0) {
        return {
            status: 409,
            body: {
                success: false,
                message: "You have already answered this question in this cycle."
            }
        };
    }

    const correctOption = getCorrectOption(
        options,
        question.correct_answer
    );

    const isCorrect = Boolean(
        correctOption &&
        getOptionAliases(correctOption).some(
            value => normalize(value) === normalize(answer)
        )
    );

    await db.execute({
        sql: `
            INSERT INTO exam_student_answers (
                id,
                student_id,
                question_id,
                cycle_number,
                selected_answer,
                is_correct
            )
            VALUES (?, ?, ?, ?, ?, ?)
        `,
        args: [
            randomUUID(),
            student.id,
            questionId,
            cycle,
            answer,
            isCorrect ? 1 : 0
        ]
    });

    const progressResult = await db.execute({
        sql: `
            SELECT
                COUNT(*) AS completed,
                SUM(is_correct) AS correct
            FROM exam_student_answers
            WHERE student_id = ?
              AND cycle_number = ?
        `,
        args: [student.id, cycle]
    });

    const progress = progressResult.rows[0];

    return {
        status: 200,
        body: {
            success: true,
            correct: isCorrect,
            correctAnswer: correctOption
                ? String(
                    correctOption.text ??
                    correctOption.value ??
                    correctOption.label ??
                    correctOption.key
                )
                : String(question.correct_answer || ""),
            explanation: question.explanation || "",
            progress: {
                completed: Number(progress.completed || 0),
                correct: Number(progress.correct || 0)
            }
        }
    };
}

export default async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");

    if (req.method !== "POST") {
        return res.status(405).json({
            success: false,
            message: "Method not allowed."
        });
    }

    try {
        const db = getDatabase();
        const body = req.body || {};
        const action = body.action;

        if (action === "login") {
            const result = await loginStudent(db, body.code);
            return res.status(result.status).json(result.body);
        }

        const student = await getStudent(req, db);

        if (!student) {
            return res.status(401).json({
                success: false,
                message: "Your session has expired. Please log in again."
            });
        }

        if (action === "next") {
            const result = await getNextQuestion(db, student);
            return res.status(result.status).json(result.body);
        }

        if (action === "answer") {
            const result = await submitAnswer(db, student, body);
            return res.status(result.status).json(result.body);
        }

        return res.status(400).json({
            success: false,
            message: "Unknown action."
        });

    } catch (error) {
        console.error("Student exam API error:", error);

        return res.status(500).json({
            success: false,
            message: "A server error occurred. Please try again."
        });
    }
}
