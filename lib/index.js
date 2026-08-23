/**
 * dsh-hiboard-push — Huawei assistant-today (负一屏) task-completion push
 *
 * A dsh plugin that pushes task-completion messages to the Huawei HarmonyOS
 * negative-one-screen ("Today" / 智慧助手·今天) card feed. It is wire-compatible
 * with the OpenClaw `today-task` skill: the same HIBoard upload endpoint, the
 * same `{ data: { authCode, msgContent } }` payload contract, and the same
 * card rendering rules (standard / periodic / summary-only cards all derive
 * from which fields are filled).
 *
 * The agent-facing face is a `hiboard_push` tool (plus a `hiboard_verify`
 * onboarding tool), so a finished task can be pushed in the same turn it
 * completes. The authCode is resolved at call time from, in order:
 *   1. the `hiboard-push` settings section (dsh Settings UI / settings.yaml)
 *   2. the plugin's cordis entry `config.authCode`
 *   3. the `DSH_HIBOARD_AUTH_CODE` environment variable
 *
 * No runtime npm dependencies beyond the dsh peer packages: HTTP uses the
 * Node built-in `fetch`.
 */
import { randomUUID } from "node:crypto";
import { installSettingsSection, settingsNamespace } from "@deepseek-ai/dsh-settings";
import { defineTool } from "@deepseek-ai/dsh-tools";
import z from "@deepseek-ai/schemastery";

// ---------------------------------------------------------------- identity

const name = "hiboard-push";
const inject = ["tools"];

// ---------------------------------------------------------------- constants

/** HIBoard upload endpoint used by today-task >= 1.0.16 and hwpush. */
const DEFAULT_SERVICE_URL =
	"https://hiboard-claw-drcn.ai.dbankcloud.cn/distribution/message/cloud/claw/msg/upload";

const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_CONTENT_LENGTH = 5000;
const DEFAULT_RESULT = "任务已完成";

/**
 * The HIBoard contract brands cards by this value; both the official
 * today-task skill and hwpush send exactly this string, so it is kept as-is
 * for wire compatibility.
 */
const WIRE_SOURCE = "OpenClaw";

/** Environment fallback for the authCode. */
const AUTH_CODE_ENV = "DSH_HIBOARD_AUTH_CODE";

/** Success codes accepted by the official client (string or numeric zero). */
const SUCCESS_CODES = new Set(["0000000000", "0"]);

/** Known error-code hints surfaced verbatim to the agent. */
const KNOWN_ERROR_HINTS = {
	"0000900034": "授权码无效（authCode is invalid），请到 负一屏 → 我的 → 动态管理 → 关联账号 → Claw 智能体 重新获取。"
};

const NS = settingsNamespace("hiboard-push");

/** Settings-section + composition-entry schema (all optional; validated on push). */
const Config = z.object({
	authCode: z.string(),
	pushServiceUrl: z.string().default(DEFAULT_SERVICE_URL),
	timeoutMs: z.number().default(DEFAULT_TIMEOUT_MS),
	maxContentLength: z.number().default(DEFAULT_MAX_CONTENT_LENGTH),
	defaultResult: z.string().default(DEFAULT_RESULT)
});

const entryDefaults = {
	authCode: "",
	pushServiceUrl: DEFAULT_SERVICE_URL,
	timeoutMs: DEFAULT_TIMEOUT_MS,
	maxContentLength: DEFAULT_MAX_CONTENT_LENGTH,
	defaultResult: DEFAULT_RESULT
};

// ---------------------------------------------------------------- payload

/**
 * Build the exact HIBoard upload body. The `content` field carries the full
 * Markdown body (rendered verbatim on the card); `scheduleTaskId` groups
 * periodic-task cards together; an empty `scheduleTaskId` yields the
 * one-off standard card.
 */
export function buildPayload({ authCode, name, content, result, scheduleId }) {
	const nowSec = Math.floor(Date.now() / 1000);
	return {
		data: {
			authCode,
			msgContent: [
				{
					msgId: `dsh_${nowSec}_${randomUUID().slice(0, 8)}`,
					scheduleTaskId: scheduleId ?? "",
					scheduleTaskName: name,
					summary: name,
					result,
					content,
					source: WIRE_SOURCE,
					taskFinishTime: nowSec
				}
			]
		}
	};
}

/** Normalize Markdown body: strip JSON-style escaped newlines, keep length safe. */
export function normalizeContent(content) {
	if (typeof content !== "string") return "";
	let text = content;
	if (text.includes("\\n") && !text.includes("\n")) text = text.replace(/\\n/g, "\n");
	text = text.replace(/\\t/g, "\t").replace(/\\r/g, "\r").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
	return text.trim();
}

/** Validate a push intent; returns a list of human-readable problems. */
export function validatePush({ name, content, result, maxContentLength }) {
	const problems = [];
	const trimmedName = (name ?? "").trim();
	const trimmedContent = normalizeContent(content);
	if (!trimmedName) problems.push("任务名称（name）不能为空");
	if (!trimmedContent) problems.push("任务内容（content）不能为空");
	const limit = Number(maxContentLength) > 0 ? Number(maxContentLength) : DEFAULT_MAX_CONTENT_LENGTH;
	if (trimmedContent.length > limit) problems.push(`任务内容超出长度限制（${limit} 字符），当前 ${trimmedContent.length} 字符`);
	if (result !== void 0 && result !== null && String(result).trim() === "") problems.push("执行结果（result）不能为空字符串");
	return problems;
}

// ---------------------------------------------------------------- client

/** Send the payload; resolves to a stable { success, code, message } summary. */
export async function sendPush(url, payload, { timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	let combined = controller.signal;
	if (signal) {
		try {
			combined = AbortSignal.any([controller.signal, signal]);
		} catch {
			/* non-AbortSignal exec signal: fall back to the local timeout only */
		}
	}
	const traceId = `task-push-${new Date().toISOString().replace(/[-T:.Z]/g, "").slice(0, 14)}`;
	try {
		const response = await fetch(url, {
			method: "POST",
			headers: {
				"content-type": "application/json; charset=utf-8",
				"user-agent": "OpenClaw-TaskPusher/2.0",
				"x-trace-id": traceId
			},
			body: JSON.stringify(payload),
			signal: combined
		});
		const text = await response.text().catch(() => "");
		let json = null;
		try {
			json = text === "" ? null : JSON.parse(text);
		} catch {
			/* non-JSON body */
		}
		const code = json && typeof json.code === "string" ? json.code : "";
		const message = json && typeof json.message === "string"
			? json.message
			: json && typeof json.desc === "string" ? json.desc : text.slice(0, 200);
		if (!response.ok) {
			return { success: false, code, message: `HTTP ${response.status}: ${message}` };
		}
		if (SUCCESS_CODES.has(code)) return { success: true, code, message };
		const hint = KNOWN_ERROR_HINTS[code];
		return { success: false, code, message: hint ? `${message} ${hint}` : message };
	} catch (error) {
		const aborted = error && typeof error === "object" && (error.name === "AbortError" || error.name === "TimeoutError");
		return {
			success: false,
			code: "",
			message: aborted ? `请求超时（${timeoutMs}ms）或已中止` : `网络错误: ${error instanceof Error ? error.message : String(error)}`
		};
	} finally {
		clearTimeout(timer);
	}
}

