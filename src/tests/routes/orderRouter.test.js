const { execSync } = require("node:child_process");
const request = require("supertest");
const app = require("../../service.js");

require("dotenv").config({ quiet: true });

const { Role, DB } = require("../../database/database.js");
const { setAuth } = require("../../routes/authRouter.js");

const testUser = { name: "pizza diner", email: "reg@test.com", password: "a" };
let testUserAuthToken;
let testUserId;

const adminUser = {
	name: "pizza admin",
	email: "admin@test.com",
	password: "a",
	roles: [{ role: Role.Admin }],
};
let adminAuthToken;

function expectValidJwt(potentialJwt) {
	expect(potentialJwt).toMatch(
		/^[a-zA-Z0-9\-_]*\.[a-zA-Z0-9\-_]*\.[a-zA-Z0-9\-_]*$/,
	);
}

function randomName() {
	return Math.random().toString(36).substring(2, 12);
}

// Stub the factory fetch so order tests never hit the real network.
// Returns a minimal JSON body the route expects.
function stubFactoryFetch() {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async () => ({
		ok: true,
		status: 200,
		json: async () => ({
			reportUrl: "https://example.test/report",
			jwt: "stubfactoryjwt",
		}),
	});
	return () => {
		globalThis.fetch = originalFetch;
	};
}

beforeAll(async () => {
	testUser.email = `${randomName()}@test.com`;

	if (process.env.RUN_LOCAL_CONTAINERS === "true") {
		try {
			execSync("cd ~/programs/containers/mysql/ && podman compose up -d");
		} catch (error) {
			console.error("Failed to execute script before tests:", error);
			throw error;
		}
	}

	const registerRes = await request(app).post("/api/auth").send(testUser);
	testUserAuthToken = registerRes.body.token;
	testUserId = registerRes.body.user.id;
	expectValidJwt(testUserAuthToken);

	adminUser.name = randomName();
	adminUser.email = `${adminUser.name}@admin.com`;
	const adminDbUser = await DB.addUser(adminUser);
	adminUser.id = adminDbUser.id;
	adminAuthToken = await setAuth(adminDbUser);
	expectValidJwt(adminAuthToken);
});

afterAll(() => {
	// Restore the real fetch so other suites are not affected.
});

test("GET /api/order/menu – returns the menu", async () => {
	const res = await request(app).get("/api/order/menu");
	expect(res.status).toBe(200);
	expect(Array.isArray(res.body)).toBe(true);
});

test("PUT /api/order/menu – admin can add a menu item", async () => {
	const item = {
		title: `TestPizza-${randomName()}`,
		description: "A test pie",
		image: "pizza9.png",
		price: 0.05,
	};
	const res = await request(app)
		.put("/api/order/menu")
		.set("Authorization", `Bearer ${adminAuthToken}`)
		.set("Content-Type", "application/json")
		.send(item);
	expect(res.status).toBe(200);
	expect(res.body).toContainEqual(
		expect.objectContaining({ title: item.title, price: item.price }),
	);
});

test("PUT /api/order/menu – non-admin cannot add a menu item", async () => {
	const res = await request(app)
		.put("/api/order/menu")
		.set("Authorization", `Bearer ${testUserAuthToken}`)
		.set("Content-Type", "application/json")
		.send({
			title: "SneakyPizza",
			description: "no",
			image: "pizza9.png",
			price: 0.05,
		});
	expect(res.status).toBe(403);
});

test("PUT /api/order/menu – rejects a negative price", async () => {
	const res = await request(app)
		.put("/api/order/menu")
		.set("Authorization", `Bearer ${adminAuthToken}`)
		.set("Content-Type", "application/json")
		.send({
			title: "NegativePizza",
			description: "bad",
			image: "pizza9.png",
			price: -1,
		});
	// The default error handler also returns a stack trace, so match on message.
	expect(res.status).toBe(400);
	expect(res.body.message).toBe("price must be a non-negative number");
});

test("POST /api/order – rejects a payload that carries a price", async () => {
	const menuItem = (await DB.getMenu())[0];
	// Prices are server-side authority (Attack 2), so any client price is a
	// tampering attempt and must be rejected outright.
	for (const price of [0.0001, -1000]) {
		const res = await request(app)
			.post("/api/order")
			.set("Authorization", `Bearer ${testUserAuthToken}`)
			.set("Content-Type", "application/json")
			.send({
				franchiseId: 1,
				storeId: 1,
				items: [{ menuId: menuItem.id, price }],
			});
		expect(res.status).toBe(400);
		expect(res.body.message).toBe("order items must only carry menuId");
	}
});

test("POST /api/order – uses the DB price, ignoring the payload price", async () => {
	const restore = stubFactoryFetch();
	try {
		// Look up a real menu item so we know the authoritative price.
		const menu = await DB.getMenu();
		const menuItem = menu[0];

		const res = await request(app)
			.post("/api/order")
			.set("Authorization", `Bearer ${testUserAuthToken}`)
			.set("Content-Type", "application/json")
			.send({
				franchiseId: 1,
				storeId: 1,
				items: [{ menuId: menuItem.id }],
			});

		expect(res.status).toBe(200);
		// The order items must carry the DB price, not any payload price.
		expect(res.body.order.items).toEqual([
			{
				menuId: menuItem.id,
				description: menuItem.description,
				price: Number(menuItem.price),
			},
		]);

		// The persisted order items must also carry the menu DB price.
		const { orders } = await DB.getOrders({ id: testUserId });
		const stored = orders.find((o) => o.id === res.body.order.id);
		expect(stored.items).toEqual([
			{
				id: expect.any(Number),
				menuId: menuItem.id,
				description: menuItem.description,
				price: Number(menuItem.price),
			},
		]);
	} finally {
		restore();
	}
});

test("POST /api/order – rejects an unknown menuId", async () => {
	const restore = stubFactoryFetch();
	try {
		const res = await request(app)
			.post("/api/order")
			.set("Authorization", `Bearer ${testUserAuthToken}`)
			.set("Content-Type", "application/json")
			.send({ franchiseId: 1, storeId: 1, items: [{ menuId: 999999999 }] });
		expect(res.status).toBe(404);
		expect(res.body.message).toBe("unknown menu item");
	} finally {
		restore();
	}
});

test("POST /api/order – rejects a payload with no items", async () => {
	const res = await request(app)
		.post("/api/order")
		.set("Authorization", `Bearer ${testUserAuthToken}`)
		.set("Content-Type", "application/json")
		.send({ franchiseId: 1, storeId: 1 });
	expect(res.status).toBe(400);
	expect(res.body.message).toBe("franchiseId, storeId, items are required");
});

test("POST /api/order – rejects an item with no menuId", async () => {
	const res = await request(app)
		.post("/api/order")
		.set("Authorization", `Bearer ${testUserAuthToken}`)
		.set("Content-Type", "application/json")
		.send({ franchiseId: 1, storeId: 1, items: [{ description: "x" }] });
	expect(res.status).toBe(400);
	expect(res.body.message).toBe("menuId must be a positive integer");
});

test("POST /api/order – rejects a null item", async () => {
	const res = await request(app)
		.post("/api/order")
		.set("Authorization", `Bearer ${testUserAuthToken}`)
		.set("Content-Type", "application/json")
		.send({ franchiseId: 1, storeId: 1, items: [null] });
	expect(res.status).toBe(400);
	expect(res.body.message).toBe("menuId must be a positive integer");
});

test("POST /api/order – rejects a malformed items payload", async () => {
	const res = await request(app)
		.post("/api/order")
		.set("Authorization", `Bearer ${testUserAuthToken}`)
		.set("Content-Type", "application/json")
		.send({ franchiseId: 1, storeId: 1, items: "not-an-array" });
	expect(res.status).toBe(400);
	expect(res.body.message).toBe("items must be a non-empty array");
});

test("POST /api/order – rejects a non-integer menuId", async () => {
	const res = await request(app)
		.post("/api/order")
		.set("Authorization", `Bearer ${testUserAuthToken}`)
		.set("Content-Type", "application/json")
		.send({
			franchiseId: 1,
			storeId: 1,
			items: [{ menuId: "abc" }],
		});
	expect(res.status).toBe(400);
	expect(res.body.message).toBe("menuId must be a positive integer");
});

test("POST /api/order – rejects unauthenticated request", async () => {
	const res = await request(app)
		.post("/api/order")
		.set("Content-Type", "application/json")
		.send({ franchiseId: 1, storeId: 1, items: [{ menuId: 1 }] });
	expect(res.status).toBe(401);
	expect(res.body).toEqual({ message: "unauthorized" });
});

test("GET /api/order – returns orders for the authenticated user", async () => {
	const restore = stubFactoryFetch();
	try {
		await request(app)
			.post("/api/order")
			.set("Authorization", `Bearer ${testUserAuthToken}`)
			.set("Content-Type", "application/json")
			.send({
				franchiseId: 1,
				storeId: 1,
				items: [{ menuId: (await DB.getMenu())[0].id }],
			});

		const res = await request(app)
			.get("/api/order")
			.set("Authorization", `Bearer ${testUserAuthToken}`);
		expect(res.status).toBe(200);
		expect(res.body).toHaveProperty("orders");
		expect(res.body.dinerId).toBe(testUserId);
	} finally {
		restore();
	}
});
