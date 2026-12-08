const express = require("express");
const config = require("../config.js");
const metrics = require("../metrics.js");
const logger = require("../logger.js");
const { Role, DB } = require("../database/database.js");
const { authRouter } = require("./authRouter.js");
const { asyncHandler, StatusCodeError } = require("../endpointHelper.js");
const { validateOrderPayload, validateMenuItem } = require("../validate.js");

const orderRouter = express.Router();

orderRouter.docs = [
	{
		method: "GET",
		path: "/api/order/menu",
		description: "Get the pizza menu",
		example: `curl localhost:3000/api/order/menu`,
		response: [
			{
				id: 1,
				title: "Veggie",
				image: "pizza1.png",
				price: 0.0038,
				description: "A garden of delight",
			},
		],
	},
	{
		method: "PUT",
		path: "/api/order/menu",
		requiresAuth: true,
		description: "Add an item to the menu",
		example: `curl -X PUT localhost:3000/api/order/menu -H 'Content-Type: application/json' -d '{ "title":"Student", "description": "No topping, no sauce, just carbs", "image":"pizza9.png", "price": 0.0001 }'  -H 'Authorization: Bearer tttttt'`,
		response: [
			{
				id: 1,
				title: "Student",
				description: "No topping, no sauce, just carbs",
				image: "pizza9.png",
				price: 0.0001,
			},
		],
	},
	{
		method: "GET",
		path: "/api/order",
		requiresAuth: true,
		description: "Get the orders for the authenticated user",
		example: `curl -X GET localhost:3000/api/order  -H 'Authorization: Bearer tttttt'`,
		response: {
			dinerId: 4,
			orders: [
				{
					id: 1,
					franchiseId: 1,
					storeId: 1,
					date: "2024-06-05T05:14:40.000Z",
					items: [{ id: 1, menuId: 1, description: "Veggie", price: 0.05 }],
				},
			],
			page: 1,
		},
	},
	{
		method: "POST",
		path: "/api/order",
		requiresAuth: true,
		description: "Create a order for the authenticated user",
		example: `curl -X POST localhost:3000/api/order -H 'Content-Type: application/json' -d '{"franchiseId": 1, "storeId":1, "items":[{ "menuId": 1 }]}'  -H 'Authorization: Bearer tttttt'`,
		response: {
			order: {
				franchiseId: 1,
				storeId: 1,
				items: [{ menuId: 1, description: "Veggie", price: 0.05 }],
				id: 1,
			},
			jwt: "1111111111",
		},
	},
];

// getMenu
orderRouter.get(
	"/menu",
	asyncHandler(async (req, res) => {
		res.send(await DB.getMenu());
	}),
);

// addMenuItem
orderRouter.put(
	"/menu",
	authRouter.authenticateToken,
	asyncHandler(async (req, res) => {
		if (!req.user.isRole(Role.Admin)) {
			throw new StatusCodeError("unable to add menu item", 403);
		}

		const addMenuItemReq = req.body;
		validateMenuItem(addMenuItemReq);
		await DB.addMenuItem(addMenuItemReq);
		res.send(await DB.getMenu());
	}),
);

// getOrders
orderRouter.get(
	"/",
	authRouter.authenticateToken,
	asyncHandler(async (req, res) => {
		res.json(await DB.getOrders(req.user, req.query.page));
	}),
);

// Chaos injection endpoint for chaos testing
let enableChaos = false;
orderRouter.put(
	"/chaos/:state",
	authRouter.authenticateToken,
	asyncHandler(async (req, res) => {
		// Only the admin user can enable chaos testing
		if (req.user.isRole(Role.Admin)) {
			enableChaos = req.params.state === "true";
		}

		res.json({ chaos: enableChaos });
	}),
);

// Installing middleware for the chaos to happen
orderRouter.post("/", (req, res, next) => {
	if (enableChaos && Math.random() < 0.5) {
		throw new StatusCodeError("Chaos monkey", 500);
	}
	next();
});

// createOrder
orderRouter.post(
	"/",
	authRouter.authenticateToken,
	asyncHandler(async (req, res) => {
		const orderReq = req.body;
		validateOrderPayload(orderReq);
		// addDinerOrder sources price/description from the menu DB, so the
		// returned order items (and the revenue total below) carry server-side
		// prices, never the payload's.
		const order = await DB.addDinerOrder(req.user, orderReq);
		const pizzaCount = order.items.length;
		const price = order.items.reduce(
			(total, item) => total + (Number(item.price) || 0),
			0,
		);
		const start = Date.now();
		const factoryUrl = `${config.factory.url}/api/order`;
		const factoryBody = {
			diner: {
				id: req.user.id,
				name: req.user.name,
				email: req.user.email,
			},
			order,
		};
		let r;
		let j;
		try {
			r = await fetch(factoryUrl, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					authorization: `Bearer ${config.factory.apiKey}`,
				},
				body: JSON.stringify(factoryBody),
			});
			// Inside the try so a malformed body also counts as a failure.
			j = await r.json();
		} catch (error) {
			logger.factoryRequest({
				user: req.user,
				url: factoryUrl,
				requestBody: factoryBody,
				durationMs: Date.now() - start,
				error,
			});
			metrics.pizzaPurchase(false, Date.now() - start, 0, pizzaCount);
			throw error;
		}
		logger.factoryRequest({
			user: req.user,
			url: factoryUrl,
			requestBody: factoryBody,
			responseBody: j,
			statusCode: r.status,
			durationMs: Date.now() - start,
		});
		const latency = Date.now() - start;
		metrics.pizzaPurchase(r.ok, latency, r.ok ? price : 0, pizzaCount);
		if (r.ok) {
			res.send({ order, followLinkToEndChaos: j.reportUrl, jwt: j.jwt });
		} else {
			res.status(500).send({
				message: "Failed to fulfill order at factory",
				followLinkToEndChaos: j.reportUrl,
			});
		}
	}),
);

module.exports = orderRouter;
