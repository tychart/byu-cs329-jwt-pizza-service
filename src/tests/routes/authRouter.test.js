const { execSync } = require("child_process");
const request = require("supertest");
const app = require("../../service");
const { lockDurationFor } = require("../../routes/authRouter.js");

// 1. Load environment variables from your .env file
require("dotenv").config({ quiet: true });

const testUser = { name: "pizza diner", email: "reg@test.com", password: "a" };
let testUserAuthToken;

function expectValidJwt(potentialJwt) {
	expect(potentialJwt).toMatch(
		/^[a-zA-Z0-9\-_]*\.[a-zA-Z0-9\-_]*\.[a-zA-Z0-9\-_]*$/,
	);
}

beforeAll(async () => {
	testUser.email = Math.random().toString(36).substring(2, 12) + "@test.com";

	// Make sure Database is up
	if (process.env.RUN_LOCAL_CONTAINERS === "true") {
		try {
			// 2. Run your shell command or script here
			// Example running a command: execSync('npm run db:reset');
			// Example running a script: execSync('sh ./scripts/setup.sh');
			execSync("cd ~/programs/containers/mysql/ && podman compose up -d");
			// console.log("Executed shell command to start up podman db")
		} catch (error) {
			console.error("Failed to execute script before tests:", error);
			throw error; // Fail the test suite if the setup script fails
		}
	}

	const registerRes = await request(app).post("/api/auth").send(testUser);
	testUserAuthToken = registerRes.body.token;
	expectValidJwt(testUserAuthToken);
});

test("login", async () => {
	const loginRes = await request(app).put("/api/auth").send(testUser);
	expect(loginRes.status).toBe(200);
	expectValidJwt(loginRes.body.token);

	const expectedUser = { ...testUser, roles: [{ role: "diner" }] };
	delete expectedUser.password;
	expect(loginRes.body.user).toMatchObject(expectedUser);
});

test("register", async () => {
	const registerResBad = await request(app).post("/api/auth");
	expect(registerResBad.status).toBe(400);

	const newUser = {
		...testUser,
		email: Math.random().toString(36).substring(2, 12) + "@test.com",
	};
	const registerRes = await request(app).post("/api/auth").send(newUser);
	expect(registerRes.status).toBe(200);
	expectValidJwt(registerRes.body.token);

	const expectedUser = { ...newUser, roles: [{ role: "diner" }] };
	delete expectedUser.password;
	expect(registerRes.body.user).toMatchObject(expectedUser);
});

test("register rejects an email that is already taken", async () => {
	const registerRes = await request(app).post("/api/auth").send(testUser);
	expect(registerRes.status).toBe(409);
	expect(registerRes.body).toMatchObject({ message: "email already taken" });
});

test("logout", async () => {
	const deleteResBad = await request(app)
		.delete("/api/auth")
		.set("Authorization", `Bearer notavalidauthtoken`);
	expect(deleteResBad.status).toBe(401);

	const deleteRes = await request(app)
		.delete("/api/auth")
		.set("Authorization", `Bearer ${testUserAuthToken}`);
	expect(deleteRes.status).toBe(200);
	expect(deleteRes.body).toMatchObject({ message: "logout successful" });
});

// ---------------------------------------------------------------------------
// Attack 4 regressions: empty-password login bypass and brute force
// ---------------------------------------------------------------------------

test("login rejects an empty password", async () => {
	// (Attack 4) An empty password must never log anyone in: 401, no token.
	const res = await request(app)
		.put("/api/auth")
		.send({ email: testUser.email, password: "" });
	expect(res.status).toBe(401);
	expect(res.body).toMatchObject({ message: "unknown user" });
	expect(res.body.token).toBeUndefined();
});

test("login rejects a missing password", async () => {
	const res = await request(app)
		.put("/api/auth")
		.send({ email: testUser.email });
	expect(res.status).toBe(400);
	expect(res.body).toMatchObject({
		message: "email and password are required",
	});
});

test("login locks out repeated failed attempts", async () => {
	// Register a throwaway user so the failure counter starts clean.
	const throwaway = {
		name: "lockout-" + Math.random().toString(36).substring(2, 12),
		email: Math.random().toString(36).substring(2, 12) + "@test.com",
		password: "a",
	};
	const registerRes = await request(app).post("/api/auth").send(throwaway);
	expect(registerRes.status).toBe(200);

	// Five wrong-password attempts fail (404), then the sixth is locked out.
	for (let i = 0; i < 5; i++) {
		const res = await request(app)
			.put("/api/auth")
			.send({ email: throwaway.email, password: "b" });
		expect(res.status).toBe(404);
		expect(res.body).toMatchObject({ message: "unknown user" });
	}
	const lockedRes = await request(app)
		.put("/api/auth")
		.send({ email: throwaway.email, password: "b" });
	expect(lockedRes.status).toBe(429);
	expect(lockedRes.body).toMatchObject({ message: "locked out" });
});

test("issued tokens expire after one hour and are signed with HS256", async () => {
	// (Attack 1) Tokens must carry an expiry and the algorithm is pinned.
	const res = await request(app).put("/api/auth").send(testUser);
	expect(res.status).toBe(200);

	const [header, payload] = res.body.token
		.split(".")
		.slice(0, 2)
		.map((part) => JSON.parse(Buffer.from(part, "base64url").toString("utf8")));
	expect(header.alg).toBe("HS256");
	expect(payload.exp - payload.iat).toBe(60 * 60);
});

test("lockout duration doubles past the threshold and caps at one hour", () => {
	// 5 failures (threshold) -> 30s, then 60s, 120s, ... capped at 1h.
	expect(lockDurationFor(5)).toBe(30_000);
	expect(lockDurationFor(6)).toBe(60_000);
	expect(lockDurationFor(7)).toBe(120_000);
	expect(lockDurationFor(20)).toBe(60 * 60_000);
});
