const mysql = require("mysql2/promise");
const bcrypt = require("bcrypt");
const config = require("../config.js");
const logger = require("../logger.js");
const { StatusCodeError } = require("../endpointHelper.js");
const { Role } = require("../model/model.js");
const dbModel = require("./dbModel.js");

// MySQL signal for a UNIQUE constraint violation (e.g. a duplicate user email).
// Turn it into a readable 409 so clients never see a raw database error.
function throwIfDuplicateEmail(err) {
	if (err.code === "ER_DUP_ENTRY") {
		throw new StatusCodeError("email already taken", 409);
	}
	throw err;
}
// Every SQL statement the service runs flows through here, so query logging
// lives in one place instead of being sprinkled across the DB methods.
async function logQuery(sql, params, run) {
	const start = process.hrtime.bigint();
	try {
		const result = await run();
		logger.databaseQuery({
			sql,
			params,
			durationMs: Number(process.hrtime.bigint() - start) / 1e6,
			rowCount: rowCountOf(result),
		});
		return result;
	} catch (error) {
		logger.databaseQuery({
			sql,
			params,
			durationMs: Number(process.hrtime.bigint() - start) / 1e6,
			error,
		});
		throw error;
	}
}

function rowCountOf(result) {
	if (Array.isArray(result)) {
		return result.length;
	}
	if (result && typeof result === "object" && "affectedRows" in result) {
		return result.affectedRows;
	}
	return undefined;
}

class DB {
	constructor() {
		this.initialized = this.initializeDatabase();
	}

	async getMenu() {
		const connection = await this.getConnection();
		try {
			const rows = await this.query(connection, `SELECT * FROM menu`);
			return rows;
		} finally {
			connection.end();
		}
	}

	async addMenuItem(item) {
		const connection = await this.getConnection();
		try {
			const addResult = await this.query(
				connection,
				`INSERT INTO menu (title, description, image, price) VALUES (?, ?, ?, ?)`,
				[item.title, item.description, item.image, item.price],
			);
			return { ...item, id: addResult.insertId };
		} finally {
			connection.end();
		}
	}

	async addUser(user) {
		const connection = await this.getConnection();
		try {
			const hashedPassword = await bcrypt.hash(user.password, 10);

			const userResult = await this.query(
				connection,
				`INSERT INTO user (name, email, password) VALUES (?, ?, ?)`,
				[user.name, user.email, hashedPassword],
			).catch(throwIfDuplicateEmail);
			const userId = userResult.insertId;
			for (const role of user.roles) {
				switch (role.role) {
					case Role.Franchisee: {
						const franchiseId = await this.getID(
							connection,
							"name",
							role.object,
							"franchise",
						);
						await this.query(
							connection,
							`INSERT INTO userRole (userId, role, objectId) VALUES (?, ?, ?)`,
							[userId, role.role, franchiseId],
						);
						break;
					}
					default: {
						await this.query(
							connection,
							`INSERT INTO userRole (userId, role, objectId) VALUES (?, ?, ?)`,
							[userId, role.role, 0],
						);
						break;
					}
				}
			}
			return { ...user, id: userId, password: undefined };
		} finally {
			connection.end();
		}
	}

	async getUser(email, password) {
		const connection = await this.getConnection();
		try {
			const userResult = await this.query(
				connection,
				`SELECT * FROM user WHERE email=?`,
				[email],
			);
			const user = userResult[0];
			// (Attack 4) An empty password is falsy, so the old guard skipped
			// bcrypt.compare and logged any user in. A missing/empty password
			// is an auth failure: reject with 401 before any query runs.
			if (!password) {
				throw new StatusCodeError("unknown user", 401);
			}
			// Always run the compare: the falsy-password guard is gone, so an
			// empty password can never skip it.
			if (!user || !(await bcrypt.compare(password, user.password))) {
				throw new StatusCodeError("unknown user", 404);
			}

			const roleResult = await this.query(
				connection,
				`SELECT * FROM userRole WHERE userId=?`,
				[user.id],
			);
			const roles = roleResult.map((r) => {
				return { objectId: r.objectId || undefined, role: r.role };
			});

			return { ...user, roles: roles, password: undefined };
		} finally {
			connection.end();
		}
	}

	async updateUser(userId, name, email, password) {
		const connection = await this.getConnection();
		try {
			const sets = [];
			const params = [];
			if (password) {
				const hashedPassword = await bcrypt.hash(password, 10);
				sets.push("password=?");
				params.push(hashedPassword);
			}
			if (email) {
				sets.push("email=?");
				params.push(email);
			}
			if (name) {
				sets.push("name=?");
				params.push(name);
			}
			if (sets.length > 0) {
				const query = `UPDATE user SET ${sets.join(", ")} WHERE id=?`;
				await this.query(connection, query, [...params, userId]).catch(
					throwIfDuplicateEmail,
				);
			}
			// getUser re-authenticates with the new password; under the Attack 4
			// fix an empty password is rejected, so only call it when a password
			// was supplied. Otherwise fetch the updated row directly — the update
			// itself is already authenticated upstream.
			if (password) {
				return this.getUser(email, password);
			}
			const userRow = await this.getRow(connection, "id", userId, "user");
			if (!userRow) {
				throw new StatusCodeError("unknown user", 404);
			}
			const roleResult = await this.query(
				connection,
				`SELECT * FROM userRole WHERE userId=?`,
				[userId],
			);
			const roles = roleResult.map((r) => ({
				objectId: r.objectId || undefined,
				role: r.role,
			}));
			return { ...userRow, roles, password: undefined };
		} finally {
			connection.end();
		}
	}

	async getUsers(page = 1, limit = 10, nameFilter = "*") {
		const connection = await this.getConnection();
		try {
			// Query-string values arrive as strings; coerce so `pageLimit + 1` is math.
			const pageLimit = Number(limit);
			const offset = this.getOffset(Number(page), pageLimit);
			const name = nameFilter.replace(/\*/g, "%");

			let users = await this.query(
				connection,
				`SELECT id, name, email FROM user WHERE name LIKE ? LIMIT ${pageLimit + 1} OFFSET ${offset}`,
				[name],
			);

			const more = users.length > pageLimit;
			if (more) {
				users = users.slice(0, pageLimit);
			}

			for (const user of users) {
				const roleResult = await this.query(
					connection,
					`SELECT role, objectId FROM userRole WHERE userId=?`,
					[user.id],
				);
				user.roles = roleResult.map((r) => ({
					objectId: r.objectId || undefined,
					role: r.role,
				}));
			}

			return [users, more];
		} finally {
			connection.end();
		}
	}

	async deleteUser(userId) {
		const connection = await this.getConnection();
		try {
			await connection.beginTransaction();
			try {
				await this.query(connection, `DELETE FROM userRole WHERE userId=?`, [
					userId,
				]);
				await this.query(connection, `DELETE FROM auth WHERE userId=?`, [
					userId,
				]);
				await this.query(connection, `DELETE FROM user WHERE id=?`, [userId]);
				await connection.commit();
			} catch {
				await connection.rollback();
				throw new StatusCodeError("unable to delete user", 500);
			}
		} finally {
			connection.end();
		}
	}

	async loginUser(userId, token) {
		token = this.getTokenSignature(token);
		const connection = await this.getConnection();
		try {
			await this.query(
				connection,
				`INSERT INTO auth (token, userId) VALUES (?, ?) ON DUPLICATE KEY UPDATE token=token`,
				[token, userId],
			);
		} finally {
			connection.end();
		}
	}

	async isLoggedIn(token) {
		token = this.getTokenSignature(token);
		const connection = await this.getConnection();
		try {
			const authResult = await this.query(
				connection,
				`SELECT userId FROM auth WHERE token=?`,
				[token],
			);
			return authResult.length > 0;
		} finally {
			connection.end();
		}
	}

	async logoutUser(token) {
		token = this.getTokenSignature(token);
		const connection = await this.getConnection();
		try {
			await this.query(connection, `DELETE FROM auth WHERE token=?`, [token]);
		} finally {
			connection.end();
		}
	}

	async getOrders(user, page = 1) {
		const connection = await this.getConnection();
		try {
			const offset = this.getOffset(page, config.db.listPerPage);
			const orders = await this.query(
				connection,
				`SELECT id, franchiseId, storeId, date FROM dinerOrder WHERE dinerId=? LIMIT ${offset},${config.db.listPerPage}`,
				[user.id],
			);
			for (const order of orders) {
				const items = await this.query(
					connection,
					`SELECT id, menuId, description, price FROM orderItem WHERE orderId=?`,
					[order.id],
				);
				order.items = items;
			}
			return { dinerId: user.id, orders: orders, page };
		} finally {
			connection.end();
		}
	}

	async addDinerOrder(user, order) {
		const connection = await this.getConnection();
		try {
			// Price authority is the menu DB, never the client payload. Resolve
			// every line to its menu row first so an unknown menuId fails the
			// whole order before anything is written.
			const items = [];
			for (const item of order.items) {
				const menuItem = await this.getRow(
					connection,
					"id",
					item.menuId,
					"menu",
				);
				if (!menuItem) {
					throw new StatusCodeError("unknown menu item", 404);
				}
				items.push({
					menuId: menuItem.id,
					description: menuItem.description,
					price: menuItem.price,
				});
			}

			const orderResult = await this.query(
				connection,
				`INSERT INTO dinerOrder (dinerId, franchiseId, storeId, date) VALUES (?, ?, ?, now())`,
				[user.id, order.franchiseId, order.storeId],
			);
			const orderId = orderResult.insertId;
			for (const item of items) {
				await this.query(
					connection,
					`INSERT INTO orderItem (orderId, menuId, description, price) VALUES (?, ?, ?, ?)`,
					[orderId, item.menuId, item.description, item.price],
				);
			}

			// Return the DB-sourced items so the response, the factory request
			// body, and the revenue metrics all use server-side prices.
			return { ...order, id: orderId, items };
		} finally {
			connection.end();
		}
	}

	async createFranchise(franchise) {
		const connection = await this.getConnection();
		try {
			for (const admin of franchise.admins) {
				const adminUser = await this.query(
					connection,
					`SELECT id, name FROM user WHERE email=?`,
					[admin.email],
				);
				if (adminUser.length === 0) {
					throw new StatusCodeError(
						`unknown user for franchise admin ${admin.email} provided`,
						404,
					);
				}
				admin.id = adminUser[0].id;
				admin.name = adminUser[0].name;
			}

			const franchiseResult = await this.query(
				connection,
				`INSERT INTO franchise (name) VALUES (?)`,
				[franchise.name],
			);
			franchise.id = franchiseResult.insertId;

			for (const admin of franchise.admins) {
				await this.query(
					connection,
					`INSERT INTO userRole (userId, role, objectId) VALUES (?, ?, ?)`,
					[admin.id, Role.Franchisee, franchise.id],
				);
			}

			return franchise;
		} finally {
			connection.end();
		}
	}

	async deleteFranchise(franchiseId) {
		const connection = await this.getConnection();
		try {
			await connection.beginTransaction();
			try {
				await this.query(connection, `DELETE FROM store WHERE franchiseId=?`, [
					franchiseId,
				]);
				await this.query(connection, `DELETE FROM userRole WHERE objectId=?`, [
					franchiseId,
				]);
				await this.query(connection, `DELETE FROM franchise WHERE id=?`, [
					franchiseId,
				]);
				await connection.commit();
			} catch {
				await connection.rollback();
				throw new StatusCodeError("unable to delete franchise", 500);
			}
		} finally {
			connection.end();
		}
	}

	async getFranchises(authUser, page = 0, limit = 10, nameFilter = "*") {
		const connection = await this.getConnection();

		// Query-string values arrive as strings; coerce so the math is numeric,
		// matching getUsers. LIMIT/OFFSET cannot be parameterized in MySQL, so
		// these stay interpolated but are guaranteed numbers.
		const pageLimit = Number(limit);
		// Franchises paginate 0-based (matching the docs example), while users
		// paginate 1-based, so franchises use page*limit rather than getOffset.
		const offset = Number(page) * pageLimit;
		const name = nameFilter.replace(/\*/g, "%");

		try {
			let franchises = await this.query(
				connection,
				`SELECT id, name FROM franchise WHERE name LIKE ? LIMIT ${pageLimit + 1} OFFSET ${offset}`,
				[name],
			);

			const more = franchises.length > limit;
			if (more) {
				franchises = franchises.slice(0, limit);
			}

			for (const franchise of franchises) {
				if (authUser?.isRole(Role.Admin)) {
					await this.getFranchise(franchise);
				} else {
					franchise.stores = await this.query(
						connection,
						`SELECT id, name FROM store WHERE franchiseId=?`,
						[franchise.id],
					);
				}
			}
			return [franchises, more];
		} finally {
			connection.end();
		}
	}

	async getUserFranchises(userId) {
		const connection = await this.getConnection();
		try {
			let franchiseIds = await this.query(
				connection,
				`SELECT objectId FROM userRole WHERE role='franchisee' AND userId=?`,
				[userId],
			);
			if (franchiseIds.length === 0) {
				return [];
			}

			franchiseIds = franchiseIds.map((v) => v.objectId);
			// mysql2 cannot bind an array of values, so build one placeholder
			// per id and pass the ids as parameters instead of interpolating.
			const placeholders = franchiseIds.map(() => "?").join(", ");
			const franchises = await this.query(
				connection,
				`SELECT id, name FROM franchise WHERE id IN (${placeholders})`,
				franchiseIds,
			);
			for (const franchise of franchises) {
				await this.getFranchise(franchise);
			}
			return franchises;
		} finally {
			connection.end();
		}
	}

	async getFranchise(franchise) {
		const connection = await this.getConnection();
		try {
			franchise.admins = await this.query(
				connection,
				`SELECT u.id, u.name, u.email FROM userRole AS ur JOIN user AS u ON u.id=ur.userId WHERE ur.objectId=? AND ur.role='franchisee'`,
				[franchise.id],
			);

			franchise.stores = await this.query(
				connection,
				`SELECT s.id, s.name, COALESCE(SUM(oi.price), 0) AS totalRevenue FROM dinerOrder AS do JOIN orderItem AS oi ON do.id=oi.orderId RIGHT JOIN store AS s ON s.id=do.storeId WHERE s.franchiseId=? GROUP BY s.id`,
				[franchise.id],
			);

			return franchise;
		} finally {
			connection.end();
		}
	}

	async createStore(franchiseId, store) {
		const connection = await this.getConnection();
		try {
			const insertResult = await this.query(
				connection,
				`INSERT INTO store (franchiseId, name) VALUES (?, ?)`,
				[franchiseId, store.name],
			);
			return { id: insertResult.insertId, franchiseId, name: store.name };
		} finally {
			connection.end();
		}
	}

	async deleteStore(franchiseId, storeId) {
		const connection = await this.getConnection();
		try {
			await this.query(
				connection,
				`DELETE FROM store WHERE franchiseId=? AND id=?`,
				[franchiseId, storeId],
			);
		} finally {
			connection.end();
		}
	}

	getOffset(currentPage = 1, listPerPage) {
		// Coerce to numbers: multiplying by an array literal was a latent bug.
		return (Number(currentPage) - 1) * Number(listPerPage);
	}

	getTokenSignature(token) {
		const parts = token.split(".");
		if (parts.length > 2) {
			return parts[2];
		}
		return "";
	}

	async query(connection, sql, params) {
		return logQuery(sql, params, async () => {
			const [results] = await connection.execute(sql, params);
			return results;
		});
	}

	async getRow(connection, key, value, table) {
		const sql = `SELECT * FROM ${table} WHERE ${key}=?`;
		const rows = await logQuery(sql, [value], async () => {
			const [result] = await connection.execute(sql, [value]);
			return result;
		});
		return rows[0];
	}

	async getID(connection, key, value, table) {
		const row = await this.getRow(connection, key, value, table);
		if (row) {
			return row.id;
		}
		throw new Error("No ID found");
	}

	async getConnection() {
		// Make sure the database is initialized before trying to get a connection.
		await this.initialized;
		return this._getConnection();
	}

	async _getConnection(setUse = true) {
		const { connection: dbConfig } = config.db;
		const connection = await mysql.createConnection({
			host: dbConfig.host,
			user: dbConfig.user,
			password: dbConfig.password,
			connectTimeout: dbConfig.connectTimeout,
			decimalNumbers: true,
			// mysql2 3.26 added the RSA key exchange used by MySQL 8's
			// caching_sha2_password plugin and refuses it over a plaintext link
			// unless explicitly allowed: retrieving the key in the clear lets a
			// network attacker substitute their own. Enable it only where the
			// link is trusted (loopback / same host); prefer `ssl` or a pinned
			// `serverPublicKey` anywhere else.
			...(dbConfig.ssl ? { ssl: dbConfig.ssl } : {}),
			...(dbConfig.allowPublicKeyRetrieval
				? { allowPublicKeyRetrieval: true }
				: {}),
		});
		if (setUse) {
			await connection.query(`USE ${dbConfig.database}`);
		}
		return connection;
	}

	async initializeDatabase() {
		try {
			const connection = await this._getConnection(false);
			try {
				const dbExists = await this.checkDatabaseExists(connection);
				console.log(
					dbExists ? "Database exists" : "Database does not exist, creating it",
				);

				await connection.query(
					`CREATE DATABASE IF NOT EXISTS ${config.db.connection.database}`,
				);
				await connection.query(`USE ${config.db.connection.database}`);

				if (!dbExists) {
					console.log("Successfully created database");
				}

				for (const statement of dbModel.tableCreateStatements) {
					await connection.query(statement);
				}

				if (!dbExists) {
					const defaultAdmin = {
						name: "常用名字",
						email: "a@jwt.com",
						password: "admin",
						roles: [{ role: Role.Admin }],
					};
					this.addUser(defaultAdmin);
				}
			} finally {
				connection.end();
			}
		} catch (err) {
			logger.exception(err, { source: "initializeDatabase" });
			// Never log the whole connection object: it contains the DB password.
			const { host, database, connectTimeout } = config.db.connection;
			console.error(
				JSON.stringify({
					message: "Error initializing database",
					exception: err.message,
					connection: { host, database, connectTimeout },
				}),
			);
		}
	}

	async checkDatabaseExists(connection) {
		const sql = `SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = ?`;
		const params = [config.db.connection.database];
		const rows = await logQuery(sql, params, async () => {
			const [result] = await connection.execute(sql, params);
			return result;
		});
		return rows.length > 0;
	}
}

const db = new DB();
module.exports = { Role, DB: db };
