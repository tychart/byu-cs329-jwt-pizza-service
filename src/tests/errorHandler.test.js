const express = require("express");
const request = require("supertest");

const { StatusCodeError } = require("../endpointHelper.js");
const {
	errorHandler,
	statusOf,
	messageOf,
	GENERIC_CLIENT_MESSAGE,
	GENERIC_SERVER_MESSAGE,
} = require("../errorHandler.js");
const httpLogger = require("../logger.js").httpLogger;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Small throwaway app: one route per behaviour, plus the real middlewares so the
// request id and the error sanitisation are exercised end to end.
function appWith(path, handler) {
	const app = express();
	app.use(httpLogger);
	app.use(express.json());
	app.get(path, handler);
	app.post(path, handler);
	app.use(errorHandler);
	return app;
}

describe("statusOf", () => {
	test("uses a StatusCodeError's own status", () => {
		expect(statusOf(new StatusCodeError("teapot", 418))).toBe(418);
	});

	test("uses HTTP status fields set by other libraries", () => {
		// body-parser sets `status`; some libraries set `statusCode`.
		expect(statusOf(Object.assign(new Error(), { status: 400 }))).toBe(400);
		expect(statusOf(Object.assign(new Error(), { statusCode: 503 }))).toBe(503);
	});

	test("falls back to 500 for missing or nonsensical statuses", () => {
		expect(statusOf(new Error("boom"))).toBe(500);
		expect(statusOf(Object.assign(new Error(), { status: 200 }))).toBe(500);
		expect(statusOf(Object.assign(new Error(), { status: 999 }))).toBe(500);
		expect(statusOf(Object.assign(new Error(), { status: "nope" }))).toBe(500);
	});
});

describe("messageOf", () => {
	test("returns curated messages for our own errors", () => {
		expect(messageOf(new StatusCodeError("unknown user", 401), 401)).toBe(
			"unknown user",
		);
		expect(
			messageOf(new StatusCodeError("unable to delete user", 500), 500),
		).toBe("unable to delete user");
	});

	test("normalises body-parser failures into plain descriptions", () => {
		const parserError = Object.assign(new Error("Unexpected token } in JSON"), {
			type: "entity.parse.failed",
			status: 400,
		});
		expect(messageOf(parserError, 400)).toBe("invalid JSON body");

		const tooLarge = Object.assign(new Error("request entity too large"), {
			type: "entity.too.large",
			status: 413,
		});
		expect(messageOf(tooLarge, 413)).toBe("request body too large");
	});

	test("hides unexpected server failures behind a generic message", () => {
		const leaky = new Error("ER_ACCESS_DENIED: password hunter2");
		expect(messageOf(leaky, 500)).toBe(GENERIC_SERVER_MESSAGE);
	});

	test("falls back to a generic message for unknown client errors", () => {
		expect(messageOf(new Error("weird internal detail"), 400)).toBe(
			GENERIC_CLIENT_MESSAGE,
		);
	});
});

describe("errorHandler", () => {
	test("never returns a stack trace or internal detail for server errors", async () => {
		const app = appWith("/boom", () => {
			throw new Error("connection refused: password hunter2");
		});

		const res = await request(app).get("/boom");

		expect(res.status).toBe(500);
		expect(res.body.message).toBe(GENERIC_SERVER_MESSAGE);
		expect(res.body).not.toHaveProperty("stack");
		expect(JSON.stringify(res.body)).not.toContain("hunter2");
		expect(JSON.stringify(res.body)).not.toContain("connection refused");
	});

	test("keeps curated StatusCodeError messages and statuses", async () => {
		const app = appWith("/teapot", () => {
			throw new StatusCodeError("short and stout", 418);
		});

		const res = await request(app).get("/teapot");

		expect(res.status).toBe(418);
		expect(res.body).toMatchObject({ message: "short and stout" });
	});

	test("turns malformed JSON into a 400 with a plain message", async () => {
		const app = appWith("/json", (req, res) => {
			res.json({ ok: true });
		});

		const res = await request(app)
			.post("/json")
			.set("Content-Type", "application/json")
			.send("{ this is not json }");

		expect(res.status).toBe(400);
		expect(res.body.message).toBe("invalid JSON body");
		expect(res.body).not.toHaveProperty("stack");
	});

	test("quotes the request id so a client report can be correlated", async () => {
		const app = appWith("/boom", () => {
			throw new Error("boom");
		});

		const res = await request(app).get("/boom");

		expect(res.headers["x-request-id"]).toMatch(UUID);
		expect(res.body.requestId).toBe(res.headers["x-request-id"]);
	});

	test("echoes an upstream request id when it looks sane", async () => {
		const app = appWith("/ok", (_req, res) => {
			res.json({ ok: true });
		});

		const res = await request(app)
			.get("/ok")
			.set("X-Request-Id", "proxy-trace-0001");

		expect(res.headers["x-request-id"]).toBe("proxy-trace-0001");
	});

	test("replaces a request id that does not look sane", async () => {
		const app = appWith("/ok", (_req, res) => {
			res.json({ ok: true });
		});

		// Node already refuses newlines in headers, so these are the shapes that
		// can actually reach the service: too short, path traversal, over-long.
		for (const hostile of ["evil", "../../etc/passwd", "x".repeat(200)]) {
			const res = await request(app).get("/ok").set("X-Request-Id", hostile);
			expect(res.headers["x-request-id"]).not.toBe(hostile);
			expect(res.headers["x-request-id"]).toMatch(UUID);
		}
	});

	test("defers to Express when the response already started", () => {
		const req = { method: "GET", path: "/partial", id: "abc" };
		const res = { headersSent: true };
		const next = vi.fn();

		errorHandler(new Error("late failure"), req, res, next);

		expect(next).toHaveBeenCalledTimes(1);
		expect(res.status).toBeUndefined();
	});
});
