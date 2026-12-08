const logger = require("./logger.js");
const { StatusCodeError } = require("./endpointHelper.js");

// ---------------------------------------------------------------------------
// Central error sanitisation
//
// Every unhandled error ends up here and becomes the only thing the client sees.
// The rule is simple:
//
//   * StatusCodeError  -> we authored the message, so it is safe to return.
//   * express.json()   -> normalise the parser's type to a plain description.
//   * everything else  -> a generic message; server internals (SQL, stack
//                         traces, connection strings) never leave the process.
//
// Stack traces are always logged, never returned.
// ---------------------------------------------------------------------------

const GENERIC_SERVER_MESSAGE = "internal server error";
const GENERIC_CLIENT_MESSAGE = "bad request";

// body-parser (used by express.json) tags its failures with a `type` and an
// HTTP `status`. Its messages describe parser internals, so translate them.
const PARSER_MESSAGES = new Map([
	["entity.parse.failed", "invalid JSON body"],
	["entity.verify.failed", "invalid request body"],
	["entity.too.large", "request body too large"],
	["encoding.unsupported", "unsupported content encoding"],
	["charset.unsupported", "unsupported charset"],
	["request.aborted", "request aborted"],
]);

// Resolve the status to send. Only 4xx/5xx are acceptable; anything else is a
// programming error and becomes a 500 rather than an accidental 200.
function statusOf(error) {
	if (error instanceof StatusCodeError) {
		return error.statusCode;
	}
	const candidate = Number(error?.statusCode ?? error?.status);
	return Number.isInteger(candidate) && candidate >= 400 && candidate <= 599
		? candidate
		: 500;
}

// Resolve the message to send. This is the only function that decides what a
// client learns about a failure.
function messageOf(error, status) {
	if (error instanceof StatusCodeError) {
		return error.message;
	}
	if (PARSER_MESSAGES.has(error?.type)) {
		return PARSER_MESSAGES.get(error.type);
	}
	return status >= 500 ? GENERIC_SERVER_MESSAGE : GENERIC_CLIENT_MESSAGE;
}

// Express error-handling middleware. Must keep all four parameters: that arity
// is how Express recognises an error handler.
function errorHandler(error, req, res, _next) {
	// A response that already started streaming cannot be replaced; let Express
	// tear the connection down instead of throwing here.
	if (res.headersSent) {
		return _next(error);
	}

	const status = statusOf(error);

	// 4xx are already recorded by the http logger at warn level, and their
	// messages are safe. Only server-side failures get the full stack logged.
	if (status >= 500) {
		logger.exception(error, {
			request: { method: req.method, path: req.path },
			requestId: req.id,
		});
	}

	res.status(status).json({
		message: messageOf(error, status),
		...(req.id ? { requestId: req.id } : {}),
	});
}

module.exports = {
	errorHandler,
	statusOf,
	messageOf,
	GENERIC_SERVER_MESSAGE,
	GENERIC_CLIENT_MESSAGE,
};
