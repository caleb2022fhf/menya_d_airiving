
import { createClient } from "@libsql/client";
import {
    createHash,
    randomBytes,
    randomUUID
} from "node:crypto";

const MAX_QUESTIONS = 20;
const QUESTION_SECONDS = 60;
const SESSION_HOURS = 12;

function getDatabase() {
    return createClient({
        url: process.env.TURSO_DATABASE_URL,
        authToken: process.env.TURSO_AUTH_TOKEN
    });
}

function hash(value) {
    return createHash("sha256").update(value).digest("hex");
}

function createToken() {
    return randomBytes(32).toString("hex");
}

function normalize(value) {
    return String(value ?? "").trim().toLowerCase();
}

function parseOptions(value) {
    try {
        const parsed =
            typeof value === "string" ? JSON.parse(value) : value;

        if (Array.isArray(parsed)) return parsed;

        if (parsed && typeof parsed === "object") {
            return Object.entries(parsed).map(([key, item]) => {
                const text =
                    typeof item === "string"
                        ? item
                        : String(
                            item?.text ??
                            item?.value ??
                            item?.label ??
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
    } catch {
        return [];
    }
}

function optionAliases(option) {
    if (typeof option === "string") return [option];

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
        optionAliases(option).some(
            value => normalize(value) === correct
        )
    ) || null;
}

function getOptionText(option) {
    if (typeof option === "string") return option;

    return String(
        option?.value ??
        option?.text ??
        option?.label ??
        option?.key ??
        ""
    );
}

async function getStudent(req, db) {
    const authorization = req.headers.authorization || "";

    if (!authorization.startsWith("Bearer ")) return null;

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
        args: [hash(token), new Date().toISOString()]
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
        Date.now() + SESSION_HOURS * 60 * 60 * 1000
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
                currentCycle: Number(student.current_cycle) || 1
            }
        }
    };
}

async function getActiveRun(db, studentId) {
    const result = await db.execute({
        sql: `
            SELECT *
            FROM student_exam_runs
            WHERE student_id = ?
              AND status = 'active'
            ORDER BY started_at DESC
            LIMIT 1
        `,
        args: [studentId]
    });

    return result.rows[0] || null;
}

async function createExamRun(db, student) {
    let cycle = Number(student.current_cycle) || 1;

    async function findQuestions(cycleNumber) {
        return db.execute({
            sql: `
                SELECT q.id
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
                LIMIT ?
            `,
            args: [student.id, cycleNumber, MAX_QUESTIONS]
        });
    }

    let questionsResult = await findQuestions(cycle);

    // All approved questions in this cycle have been used.
    // Start a new cycle.
    if (questionsResult.rows.length === 0) {
        cycle += 1;

        await db.execute({
            sql: `
                UPDATE exam_students
                SET current_cycle = ?
                WHERE id = ?
            `,
            args: [cycle, student.id]
        });

        questionsResult = await findQuestions(cycle);
    }

    const questions = questionsResult.rows;

    if (questions.length === 0) {
        return null;
    }

    const runId = randomUUID();

    await db.execute({
        sql: `
            INSERT INTO student_exam_runs (
                id,
                student_id,
                cycle_number,
                total_questions,
                current_position,
                correct_count,
                status,
                started_at
            )
            VALUES (?, ?, ?, ?, 1, 0, 'active', ?)
        `,
        args: [
            runId,
            student.id,
            cycle,
            questions.length,
            new Date().toISOString()
        ]
    });

    for (let i = 0; i < questions.length; i++) {
        await db.execute({
            sql: `
                INSERT INTO student_exam_run_questions (
                    id,
                    run_id,
                    student_id,
                    question_id,
                    position,
                    status
                )
                VALUES (?, ?, ?, ?, ?, 'pending')
            `,
            args: [
                randomUUID(),
                runId,
                student.id,
                questions[i].id,
                i + 1
            ]
        });
    }

    return getActiveRun(db, student.id);
}

async function markQuestionExpired(db, run, item) {
    const now = new Date().toISOString();

    await db.execute({
        sql: `
            UPDATE student_exam_run_questions
            SET status = 'expired',
                answered_at = ?
            WHERE id = ?
              AND status = 'active'
        `,
        args: [now, item.id]
    });

    // Record the question as used in this cycle.
    // An unanswered question receives zero marks.
    await db.execute({
        sql: `
            INSERT OR IGNORE INTO exam_student_answers (
                id,
                student_id,
                question_id,
                cycle_number,
                selected_answer,
                is_correct
            )
            VALUES (?, ?, ?, ?, NULL, 0)
        `,
        args: [
            randomUUID(),
            run.student_id,
            item.question_id,
            run.cycle_number
        ]
    });

    await db.execute({
        sql: `
            UPDATE student_exam_runs
            SET current_position = current_position + 1
            WHERE id = ?
              AND status = 'active'
        `,
        args: [run.id]
    });
}

async function finishRun(db, run) {
    const correct = Number(run.correct_count) || 0;
    const total = Number(run.total_questions) || 0;

    const percentage = total > 0
        ? Number(((correct / total) * 100).toFixed(2))
        : 0;

    const finishedAt = new Date().toISOString();

    await db.execute({
        sql: `
            UPDATE student_exam_runs
            SET status = 'completed',
                finished_at = ?
            WHERE id = ?
              AND status = 'active'
        `,
        args: [finishedAt, run.id]
    });

    return {
        success: true,
        examCompleted: true,
        result: {
            totalQuestions: total,
            correctAnswers: correct,
            wrongOrUnanswered: total - correct,
            percentage,
            cycle: Number(run.cycle_number)
        },
        message: "Exam completed successfully."
    };
}

async function getNextQuestion(db, student) {
    let run = await getActiveRun(db, student.id);

    if (!run) {
        run = await createExamRun(db, student);
    }

    if (!run) {
        return {
            status: 404,
            body: {
                success: false,
                message: "No approved questions are available."
            }
        };
    }

    // Keep moving past expired questions.
    // This loop also finishes the exam if necessary.
    for (let attempt = 0; attempt <= MAX_QUESTIONS; attempt++) {
        const position = Number(run.current_position);
        const total = Number(run.total_questions);

        if (position > total) {
            return {
                status: 200,
                body: await finishRun(db, run)
            };
        }

        const itemResult = await db.execute({
            sql: `
                SELECT
                    rq.id,
                    rq.question_id,
                    rq.position,
                    rq.started_at,
                    rq.deadline_at,
                    rq.status,
                    q.question_text,
                    q.options_json,
                    q.source_page
                FROM student_exam_run_questions rq
                JOIN exam_questions q
                    ON q.id = rq.question_id
                WHERE rq.run_id = ?
                  AND rq.position = ?
                LIMIT 1
            `,
            args: [run.id, position]
        });

        const item = itemResult.rows[0];

        if (!item) {
            return {
                status: 500,
                body: {
                    success: false,
                    message: "Exam question could not be loaded."
                }
            };
        }

        if (item.status === "pending") {
            const startedAt = new Date();
            const deadlineAt = new Date(
                startedAt.getTime() + QUESTION_SECONDS * 1000
            );

            await db.execute({
                sql: `
                    UPDATE student_exam_run_questions
                    SET status = 'active',
                        started_at = ?,
                        deadline_at = ?
                    WHERE id = ?
                      AND status = 'pending'
                `,
                args: [
                    startedAt.toISOString(),
                    deadlineAt.toISOString(),
                    item.id
                ]
            });

            item.started_at = startedAt.toISOString();
            item.deadline_at = deadlineAt.toISOString();
            item.status = "active";
        }

        if (item.status === "active") {
            const remainingMilliseconds =
                Date.parse(item.deadline_at) - Date.now();

            if (remainingMilliseconds <= 0) {
                await markQuestionExpired(db, run, item);

                run = await getActiveRun(db, student.id);

                if (!run) break;

                continue;
            }

            const options = parseOptions(item.options_json);

            if (options.length === 0) {
                return {
                    status: 422,
                    body: {
                        success: false,
                        message: "This question has no readable options. Please contact the administrator."
                    }
                };
            }

            return {
                status: 200,
                body: {
                    success: true,
                    examCompleted: false,
                    cycle: Number(run.cycle_number),
                    questionNumber: position,
                    totalQuestions: total,
                    progress: {
                        completed: position - 1,
                        total
                    },
                    remainingSeconds: Math.max(
                        1,
                        Math.ceil(remainingMilliseconds / 1000)
                    ),
                    deadlineAt: item.deadline_at,
                    question: {
                        id: item.question_id,
                        text: item.question_text,
                        options,
                        sourcePage: item.source_page
                    }
                }
            };
        }

        // If a previous request already advanced this item,
        // reload the current run position.
        run = await getActiveRun(db, student.id);

        if (!run) break;
    }

    run = await getActiveRun(db, student.id);

    if (run) {
        return {
            status: 200,
            body: await finishRun(db, run)
        };
    }

    return {
        status: 500,
        body: {
            success: false,
            message: "Unable to continue this exam."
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

    const run = await getActiveRun(db, student.id);

    if (!run) {
        return {
            status: 409,
            body: {
                success: false,
                message: "There is no active exam."
            }
        };
    }

    const itemResult = await db.execute({
        sql: `
            SELECT
                rq.id,
                rq.question_id,
                rq.position,
                rq.deadline_at,
                rq.status,
                q.options_json,
                q.correct_answer
            FROM student_exam_run_questions rq
            JOIN exam_questions q
                ON q.id = rq.question_id
            WHERE rq.run_id = ?
              AND rq.position = ?
            LIMIT 1
        `,
        args: [run.id, Number(run.current_position)]
    });

    const item = itemResult.rows[0];

    if (
        !item ||
        item.question_id !== questionId ||
        item.status !== "active"
    ) {
        return {
            status: 409,
            body: {
                success: false,
                message: "This is not the active question."
            }
        };
    }

    // The server, not the browser, controls the deadline.
    if (
        !item.deadline_at ||
        Date.parse(item.deadline_at) <= Date.now()
    ) {
        await markQuestionExpired(db, run, item);

        return {
            status: 409,
            body: {
                success: false,
                timeExpired: true,
                message: "Time is over. Moving to the next question."
            }
        };
    }

    const options = parseOptions(item.options_json);

    const selectedOption = options.find(option =>
        optionAliases(option).some(
            value => normalize(value) === normalize(selectedAnswer)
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

    const correctOption = getCorrectOption(
        options,
        item.correct_answer
    );

    const isCorrect = Boolean(
        correctOption &&
        optionAliases(correctOption).some(
            value =>
                normalize(value) === normalize(selectedAnswer)
        )
    );

    const now = new Date().toISOString();
    const answerText = getOptionText(selectedOption);

    await db.execute({
        sql: `
            UPDATE student_exam_run_questions
            SET status = 'answered',
                answered_at = ?,
                selected_answer = ?,
                is_correct = ?
            WHERE id = ?
              AND status = 'active'
        `,
        args: [
            now,
            answerText,
            isCorrect ? 1 : 0,
            item.id
        ]
    });

    await db.execute({
        sql: `
            INSERT OR IGNORE INTO exam_student_answers (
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
            Number(run.cycle_number),
            answerText,
            isCorrect ? 1 : 0
        ]
    });

    await db.execute({
        sql: `
            UPDATE student_exam_runs
            SET current_position = current_position + 1,
                correct_count = correct_count + ?
            WHERE id = ?
              AND status = 'active'
        `,
        args: [isCorrect ? 1 : 0, run.id]
    });

    const updatedResult = await db.execute({
        sql: `
            SELECT *
            FROM student_exam_runs
            WHERE id = ?
            LIMIT 1
        `,
        args: [run.id]
    });

    const updatedRun = updatedResult.rows[0];

    if (
        Number(updatedRun.current_position) >
        Number(updatedRun.total_questions)
    ) {
        return {
            status: 200,
            body: await finishRun(db, updatedRun)
        };
    }

    return {
        status: 200,
        body: {
            success: true,
            examCompleted: false,
            message: "Answer saved.",
            progress: {
                completed: Number(updatedRun.current_position) - 1,
                total: Number(updatedRun.total_questions)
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
