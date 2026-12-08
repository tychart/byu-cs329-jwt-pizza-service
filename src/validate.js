const { StatusCodeError } = require("./endpointHelper.js");

// Shared payload validation so every endpoint rejects malformed bodies the
// same way, instead of each router reinventing its own checks.

function requireFields(body, fields) {
	for (const field of fields) {
		if (!body?.[field]) {
			throw new StatusCodeError(`${fields.join(", ")} are required`, 400);
		}
	}
}

function validateOrderPayload(body) {
	requireFields(body, ["franchiseId", "storeId", "items"]);
	if (!Array.isArray(body.items) || body.items.length === 0) {
		throw new StatusCodeError("items must be a non-empty array", 400);
	}
	for (const item of body.items) {
		if (!item || !Number.isInteger(item.menuId) || item.menuId <= 0) {
			throw new StatusCodeError("menuId must be a positive integer", 400);
		}
		// Price authority lives in the menu DB, so order items may only carry
		// menuId. A payload price/description is a tampering attempt (Attack 2).
		if ("price" in item || "description" in item) {
			throw new StatusCodeError("order items must only carry menuId", 400);
		}
	}
	if (!Number.isInteger(body.franchiseId) || body.franchiseId <= 0) {
		throw new StatusCodeError("franchiseId must be a positive integer", 400);
	}
	if (!Number.isInteger(body.storeId) || body.storeId <= 0) {
		throw new StatusCodeError("storeId must be a positive integer", 400);
	}
}

function validateMenuItem(item) {
	requireFields(item, ["title", "description", "image"]);
	const price = Number(item.price);
	if (!Number.isFinite(price) || price < 0) {
		throw new StatusCodeError("price must be a non-negative number", 400);
	}
}

module.exports = { requireFields, validateOrderPayload, validateMenuItem };
