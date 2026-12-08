const express = require("express");
const jwt = require("jsonwebtoken");
const config = require("../config.js");
const { asyncHandler } = require("../endpointHelper.js");
const { DB, Role } = require("../database/database.js");
const metrics = require("../metrics.js");

const authRouter = express.Router();

// Counts login (PUT) and registration (POST) successes and failures.
authRouter.use(metrics.authTracker);

authRouter.docs = [
	{
		method: "POST",
		path: "/api/auth",
		description: "Register a new user",
		example: `curl -X POST localhost:3000/api/auth -d '{"name":"pizza diner", "email":"d@jwt.com", "password":"diner"}' -H 'Content-Type: application/json'`,
		response: {
			user: {
				id: 2,
				name: "pizza diner",
				email: "d@jwt.com",
				roles: [{ role: "diner" }],
			},
			token: "tttttt",
		},
	},
	{
		method: "PUT",
		path: "/api/auth",
		description: "Login existing user",
		example: `curl -X PUT localhost:3000/api/auth -d '{"email":"a@jwt.com", "password":"admin"}' -H 'Content-Type: application/json'`,
		response: {
			user: {
				id: 1,
				name: "常用名字",
				email: "a@jwt.com",
				roles: [{ role: "admin" }],
			},
			token: "tttttt",
		},
	},
	{
		method: "DELETE",
		path: "/api/auth",
		requiresAuth: true,
		description: "Logout a user",
		example: `curl -X DELETE localhost:3000/api/auth -H 'Authorization: Bearer tttttt'`,
		response: { message: "logout successful" },
	},
];

async function setAuthUser(req, res, next) {
	const token = readAuthToken(req);
	if (token) {
		try {
			if (await DB.isLoggedIn(token)) {
				// Check the database to make sure the token is valid. Pin the
				// algorithm (Attack 1) so a token cannot be re-signed with a
				// different algorithm than the one the service issues.
				req.user = jwt.verify(token, config.jwtSecret, {
					algorithms: ["HS256"],
				});
				req.user.isRole = (role) =>
					!!req.user.roles.find((r) => r.role === role);
			}
		} catch {
			req.user = null;
		}
	}
	next();
}

// Authenticate token
authRouter.authenticateToken = (req, res, next) => {
	if (!req.user) {
		return res.status(401).send({ message: "unauthorized" });
	}
	next();
};

// register
authRouter.post(
	"/",
	asyncHandler(async (req, res) => {
		const { name, email, password } = req.body;
		if (!name || !email || !password) {
			return res
				.status(400)
				.json({ message: "name, email, and password are required" });
		}
		const user = await DB.addUser({
			name,
			email,
			password,
			roles: [{ role: Role.Diner }],
		});
		const auth = await setAuth(user);
		metrics.recordActiveUser(user);
		res.json({ user: user, token: auth });
	}),
);

// ---------------------------------------------------------------------------
// Login brute-force protection (Attack 4 hardening)
//
// In-memory failure counter keyed by email. Past LOGIN_FAILURE_LIMIT failed
// password checks, the lockout duration doubles per additional failure
// (exponential backoff), capped at LOGIN_MAX_LOCK_MS. The endpoint returns
// 429 "locked out" until the lockout expires; a successful login deletes the
// entry, and entries older than the window are dropped.
// ---------------------------------------------------------------------------
const LOGIN_FAILURE_LIMIT = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_BASE_LOCK_MS = 30 * 1000;
const LOGIN_MAX_LOCK_MS = 60 * 60 * 1000;
const loginFailures = new Map();

// Lockout duration for a given failure count: 30s at the threshold, then
// doubling per failure, capped at one hour.
function lockDurationFor(failures) {
	return Math.min(
		LOGIN_BASE_LOCK_MS * 2 ** (failures - LOGIN_FAILURE_LIMIT),
		LOGIN_MAX_LOCK_MS,
	);
}

function isLockedOut(email) {
	const entry = loginFailures.get(email);
	if (!entry) {
		return false;
	}
	// The streak (and its lockout) expires once the window has passed.
	if (Date.now() - entry.windowStart > LOGIN_WINDOW_MS) {
		loginFailures.delete(email);
		return false;
	}
	return Date.now() < entry.lockedUntil;
}

function recordLoginFailure(email) {
	const now = Date.now();
	const entry = loginFailures.get(email);
	if (!entry || now - entry.windowStart > LOGIN_WINDOW_MS) {
		loginFailures.set(email, { count: 1, windowStart: now, lockedUntil: 0 });
		return;
	}
	entry.count += 1;
	if (entry.count >= LOGIN_FAILURE_LIMIT) {
		// Past the threshold each further failure doubles the lockout, so a
		// brute-forcer keeps getting pushed further out (capped at 1h).
		entry.lockedUntil = now + lockDurationFor(entry.count);
	}
}

// login
authRouter.put(
	"/",
	asyncHandler(async (req, res) => {
		const { email, password } = req.body;
		// (Attack 4) Required-fields check: reject bodies with no email or no
		// password (absent/null) with 400 before DB.getUser runs. An empty
		// password passes through to getUser, which rejects it with 401.
		if (email == null || password == null) {
			return res
				.status(400)
				.json({ message: "email and password are required" });
		}
		// Refuse locked-out emails before touching the DB at all.
		if (isLockedOut(email)) {
			return res.status(429).json({ message: "locked out" });
		}
		let user;
		try {
			user = await DB.getUser(email, password);
		} catch (error) {
			// Failed login attempt: count it against this email.
			recordLoginFailure(email);
			throw error;
		}
		// A successful login resets the failure counter.
		loginFailures.delete(email);
		const auth = await setAuth(user);
		metrics.recordActiveUser(user);
		res.json({ user: user, token: auth });
	}),
);

// logout
authRouter.delete(
	"/",
	authRouter.authenticateToken,
	asyncHandler(async (req, res) => {
		await clearAuth(req);
		res.json({ message: "logout successful" });
	}),
);

async function setAuth(user) {
	// Tokens expire (Attack 1 hardening) so a stolen or leaked token stops
	// working after an hour instead of living forever.
	const token = jwt.sign(user, config.jwtSecret, { expiresIn: "1h" });
	await DB.loginUser(user.id, token);
	return token;
}

async function clearAuth(req) {
	const token = readAuthToken(req);
	if (token) {
		await DB.logoutUser(token);
	}
}

function readAuthToken(req) {
	const authHeader = req.headers.authorization;
	if (authHeader) {
		return authHeader.split(" ")[1];
	}
	return null;
}

module.exports = { authRouter, setAuthUser, setAuth, lockDurationFor };
