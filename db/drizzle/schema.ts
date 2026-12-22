import { pgTable, type AnyPgColumn, index, foreignKey, uuid, text, vector, timestamp, varchar, uniqueIndex, boolean, jsonb, date, integer, bigint, numeric, bigserial, check, unique, primaryKey, pgSequence, pgEnum } from "drizzle-orm/pg-core"
import { sql } from "drizzle-orm"
import { bytea } from "../../lib/db/types.ts"

export const obanJobState = pgEnum("oban_job_state", ['available', 'scheduled', 'executing', 'retryable', 'completed', 'discarded', 'cancelled'])

export const obanJobsIdSeq = pgSequence("oban_jobs_id_seq", {  startWith: "1", increment: "1", minValue: "1", maxValue: "9223372036854775807", cache: "1", cycle: false })

export const nodes = pgTable("nodes", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	content: text().notNull(),
	embedding: vector({ dimensions: 1024 }),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	conversationId: uuid("conversation_id"),
	processedAt: timestamp("processed_at", { mode: 'date' }),
	userId: uuid("user_id").notNull(),
	access: varchar({ length: 255 }).array().default(sql`ARRAY['internal']::varchar[]`).notNull(),
	projectId: uuid("project_id"),
	timeCheckedAt: timestamp("time_checked_at", { mode: 'date' }),
	contentUpdatedAt: timestamp("content_updated_at", { mode: 'date' }),
}, (table) => [
	index("nodes_access_gin_idx").using("gin", table.access.asc().nullsLast().op("array_ops")),
	index("nodes_bm25_idx").using("bm25", table.id.asc().nullsLast().op("anyelement_bm25_ops"), table.content.asc().nullsLast().op("anyelement_bm25_ops"), table.userId.asc().nullsLast().op("anyelement_bm25_ops"), table.access.asc().nullsLast().op("anyelement_bm25_ops")).with({key_field: "id"}),
	index().using("btree", table.conversationId.asc().nullsLast().op("uuid_ops")),
	index("nodes_embedding_idx").using("hnsw", table.embedding.asc().nullsLast().op("vector_cosine_ops")),
	index().using("btree", table.projectId.asc().nullsLast().op("uuid_ops")),
	index("nodes_slipbox_idx").using("btree", table.insertedAt.asc().nullsLast().op("timestamp_ops")).where(sql`(processed_at IS NULL)`),
	index("nodes_slipbox_user_inserted_at_index").using("btree", table.userId.asc().nullsLast().op("uuid_ops"), table.insertedAt.asc().nullsLast().op("timestamp_ops")).where(sql`(processed_at IS NULL)`),
	index().using("btree", table.userId.asc().nullsLast().op("uuid_ops")),
]);

export const recurringReminders = pgTable("recurring_reminders", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	name: varchar({ length: 255 }).notNull(),
	cron: varchar({ length: 255 }).notNull(),
	timezone: varchar({ length: 255 }).default('Europe/Warsaw').notNull(),
	enabled: boolean().default(true).notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	userId: uuid("user_id").notNull(),
	instructions: text().notNull(),
	maxCostUsd: numeric("max_cost_usd", { precision: 10, scale:  2 }),
}, (table) => [
	index().using("btree", table.enabled.asc().nullsLast().op("bool_ops")),
	uniqueIndex().using("btree", table.name.asc().nullsLast().op("text_ops")),
	index().using("btree", table.userId.asc().nullsLast().op("uuid_ops")),
]);

export const links = pgTable("links", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	nodeAId: uuid("node_a_id").notNull(),
	nodeBId: uuid("node_b_id").notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	context: text(),
}, (table) => [
	index().using("btree", table.nodeAId.asc().nullsLast().op("uuid_ops")),
	uniqueIndex().using("btree", table.nodeAId.asc().nullsLast().op("uuid_ops"), table.nodeBId.asc().nullsLast().op("uuid_ops")),
	index().using("btree", table.nodeBId.asc().nullsLast().op("uuid_ops")),
]);

export const auditEvents = pgTable("audit_events", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	type: varchar({ length: 255 }).notNull(),
	source: varchar({ length: 255 }),
	meta: jsonb().default({}),
	timestamp: timestamp({ mode: 'date' }).notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	userId: uuid("user_id"),
}, (table) => [
	index("audit_events_memory_context_index").using("btree", sql`(meta ->> 'session_key'::text)`, table.timestamp.asc().nullsLast().op("timestamp_ops")).where(sql`((type)::text = 'memory_context'::text)`),
	index().using("btree", table.timestamp.asc().nullsLast().op("timestamp_ops")),
	index().using("btree", table.userId.asc().nullsLast().op("uuid_ops")),
]);

export const messages = pgTable("messages", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	conversationId: uuid("conversation_id"),
	role: varchar({ length: 255 }).notNull(),
	content: text().notNull(),
	receivedAt: timestamp("received_at", { mode: 'date' }).notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	userId: uuid("user_id").notNull(),
	sessionKey: text("session_key").notNull(),
}, (table) => [
	index().using("btree", table.conversationId.asc().nullsLast().op("uuid_ops")),
	index("messages_pending_idx").using("btree", table.receivedAt.asc().nullsLast().op("timestamp_ops")).where(sql`(conversation_id IS NULL)`),
	index("messages_pending_user_session_index").using("btree", table.userId.asc().nullsLast().op("timestamp_ops"), table.sessionKey.asc().nullsLast().op("text_ops"), table.receivedAt.asc().nullsLast().op("uuid_ops")).where(sql`(conversation_id IS NULL)`),
	index().using("btree", table.userId.asc().nullsLast().op("uuid_ops")),
]);

export const conversations = pgTable("conversations", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	startedAt: timestamp("started_at", { mode: 'date' }).notNull(),
	endedAt: timestamp("ended_at", { mode: 'date' }).notNull(),
	summary: text().notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	userId: uuid("user_id").notNull(),
	sessionKey: text("session_key").notNull(),
	access: varchar({ length: 255 }).array().default(sql`ARRAY['internal']::varchar[]`).notNull(),
	slackChannelId: varchar("slack_channel_id", { length: 255 }),
}, (table) => [
	index().using("btree", table.slackChannelId.asc().nullsLast().op("text_ops")),
	index().using("btree", table.userId.asc().nullsLast().op("uuid_ops")),
	index().using("btree", table.userId.asc().nullsLast().op("uuid_ops"), table.sessionKey.asc().nullsLast().op("uuid_ops")),
]);

export const deskReservations = pgTable("desk_reservations", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	deskId: uuid("desk_id").notNull(),
	userId: uuid("user_id"),
	date: date().notNull(),
	note: varchar({ length: 255 }),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	guestName: text("guest_name"),
	source: text().default('manual').notNull(),
}, (table) => [
	uniqueIndex().using("btree", table.deskId.asc().nullsLast().op("date_ops"), table.date.asc().nullsLast().op("uuid_ops")),
	index().using("btree", table.userId.asc().nullsLast().op("date_ops"), table.date.asc().nullsLast().op("date_ops")),
	check("desk_reservations_person", sql`(user_id IS NOT NULL) OR (guest_name IS NOT NULL)`),
	check("desk_reservations_source", sql`source = ANY (ARRAY['manual'::text, 'plan'::text])`),
]);

export const officeLayouts = pgTable("office_layouts", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	name: text().notNull(),
	width: integer().default(60).notNull(),
	height: integer().default(40).notNull(),
	elements: jsonb().default([]).notNull(),
	planChannelId: text("plan_channel_id"),
	crowdedThreshold: integer("crowded_threshold").default(6).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	check("office_layouts_crowded_threshold", sql`crowded_threshold > 0`),
	check("office_layouts_height", sql`(height >= 10) AND (height <= 400)`),
	check("office_layouts_width", sql`(width >= 10) AND (width <= 400)`),
]);

export const officeMembers = pgTable("office_members", {
	userId: uuid("user_id").primaryKey().notNull(),
	layoutId: uuid("layout_id").notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
]);

export const officePresence = pgTable("office_presence", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	userId: uuid("user_id").notNull(),
	date: date().notNull(),
	status: text().notNull(),
	source: text().notNull(),
	note: text(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index().using("btree", table.date.asc().nullsLast().op("date_ops")),
	unique("office_presence_user_date").on(table.date, table.userId),
	check("office_presence_source", sql`source = ANY (ARRAY['chat'::text, 'button'::text])`),
	check("office_presence_status", sql`status = ANY (ARRAY['office'::text, 'remote'::text, 'leave'::text])`),
]);

export const officeVisits = pgTable("office_visits", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	layoutId: uuid("layout_id").notNull(),
	startsOn: date("starts_on").notNull(),
	endsOn: date("ends_on").notNull(),
	userIds: uuid("user_ids").array().default(sql`ARRAY[]::uuid[]`).notNull(),
	guests: integer().default(0).notNull(),
	note: text().notNull(),
	createdBy: uuid("created_by"),
	cancelledAt: timestamp("cancelled_at", { mode: 'date' }),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	guestNames: text("guest_names").array().default(sql`ARRAY[]::text[]`).notNull(),
}, (table) => [
	index("office_visits_dates_index").using("btree", table.startsOn.asc().nullsLast().op("date_ops"), table.endsOn.asc().nullsLast().op("date_ops")),
	check("office_visits_guest_names", sql`cardinality(guest_names) <= guests`),
	check("office_visits_guests", sql`guests >= 0`),
	check("office_visits_people", sql`(guests > 0) OR (cardinality(user_ids) > 0)`),
	check("office_visits_range", sql`ends_on >= starts_on`),
]);

export const deskPlans = pgTable("desk_plans", {
	layoutId: uuid("layout_id").notNull(),
	date: date().notNull(),
	status: text().notNull(),
	reason: text(),
	channelId: text("channel_id"),
	messageTs: text("message_ts"),
	headsUpTs: text("heads_up_ts"),
	version: integer().default(1).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	awayUserIds: uuid("away_user_ids").array().default(sql`'{}'::uuid[]`).notNull(),
	seating: text(),
	claimedAt: timestamp("claimed_at", { mode: 'date' }),
	message: jsonb(),
	requestedBy: text("requested_by"),
}, (table) => [
	primaryKey({ columns: [table.date, table.layoutId], name: "desk_plans_pkey"}),
	check("desk_plans_status", sql`status = ANY (ARRAY['heads_up'::text, 'declined'::text, 'requested'::text, 'posting'::text, 'posted'::text])`),
]);

export const projects = pgTable("projects", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	slug: varchar({ length: 255 }).notNull(),
	name: varchar({ length: 255 }).notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	uniqueIndex().using("btree", table.slug.asc().nullsLast().op("text_ops")),
]);

export const projectMemberships = pgTable("project_memberships", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	userId: uuid("user_id").notNull(),
	projectId: uuid("project_id").notNull(),
	source: varchar({ length: 255 }).default('auto_detected').notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	removedAt: timestamp("removed_at", { mode: 'date' }),
}, (table) => [
	index().using("btree", table.projectId.asc().nullsLast().op("uuid_ops")),
	uniqueIndex().using("btree", table.userId.asc().nullsLast().op("uuid_ops"), table.projectId.asc().nullsLast().op("uuid_ops")),
]);

export const facts = pgTable("facts", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	key: varchar({ length: 255 }).notNull(),
	value: text().notNull(),
	access: varchar({ length: 255 }).array().default(sql`ARRAY['internal']::varchar[]`).notNull(),
	setByUserId: uuid("set_by_user_id"),
	validFrom: timestamp("valid_from", { mode: 'date' }),
	validUntil: timestamp("valid_until", { mode: 'date' }),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index().using("gin", table.access.asc().nullsLast().op("array_ops")),
	index().using("btree", table.key.asc().nullsLast().op("text_ops")),
	index().using("btree", table.validFrom.asc().nullsLast().op("timestamp_ops"), table.validUntil.asc().nullsLast().op("timestamp_ops")),
]);

export const mcpCustomProviders = pgTable("mcp_custom_providers", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	userId: uuid("user_id").notNull(),
	url: text().notNull(),
	name: text(),
	logoUrl: text("logo_url"),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	scope: text(),
	availability: text().array().default(sql`ARRAY['dm'::text, 'internal'::text, 'external'::text]`).notNull(),
	authHeader: text("auth_header"),
}, (table) => [
	index().using("btree", table.userId.asc().nullsLast().op("uuid_ops")),
]);

export const mcpOauthClients = pgTable("mcp_oauth_clients", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	provider: text().notNull(),
	clientId: text("client_id").notNull(),
	clientSecret: text("client_secret"),
	authorizationEndpoint: text("authorization_endpoint").notNull(),
	tokenEndpoint: text("token_endpoint").notNull(),
	registrationEndpoint: text("registration_endpoint"),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	uniqueIndex().using("btree", table.provider.asc().nullsLast().op("text_ops")),
]);

export const googleIdentities = pgTable("google_identities", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	userId: uuid("user_id").notNull(),
	googleSub: varchar("google_sub", { length: 255 }).notNull(),
	accessToken: text("access_token"),
	refreshToken: text("refresh_token"),
	tokenExpiresAt: integer("token_expires_at"),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	uniqueIndex().using("btree", table.googleSub.asc().nullsLast().op("text_ops")),
	uniqueIndex().using("btree", table.userId.asc().nullsLast().op("uuid_ops")),
]);

export const userTokens = pgTable("user_tokens", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	userId: uuid("user_id").notNull(),
	token: bytea("token").notNull(),
	context: varchar({ length: 255 }).notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	uniqueIndex().using("btree", table.context.asc().nullsLast().op("text_ops"), table.token.asc().nullsLast().op("text_ops")),
	index().using("btree", table.userId.asc().nullsLast().op("uuid_ops")),
]);

export const channelMappings = pgTable("channel_mappings", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	slackChannelId: varchar("slack_channel_id", { length: 255 }).notNull(),
	slackChannelName: varchar("slack_channel_name", { length: 255 }),
	projectId: uuid("project_id"),
	clientId: varchar("client_id", { length: 255 }),
	source: varchar({ length: 255 }).notNull(),
	status: varchar({ length: 255 }).default('active').notNull(),
	setByUserId: uuid("set_by_user_id"),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index().using("btree", table.projectId.asc().nullsLast().op("uuid_ops")),
	uniqueIndex().using("btree", table.slackChannelId.asc().nullsLast().op("text_ops")),
	index().using("btree", table.status.asc().nullsLast().op("text_ops")),
]);

export const desks = pgTable("desks", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	label: varchar({ length: 255 }).notNull(),
	locationNote: varchar("location_note", { length: 255 }),
	equipment: varchar({ length: 255 }).array().default(sql`ARRAY[]::varchar[]`).notNull(),
	active: boolean().default(true).notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	layoutId: uuid("layout_id").notNull(),
	x: integer(),
	y: integer(),
	width: integer().default(6).notNull(),
	height: integer().default(4).notNull(),
	rotation: integer().default(0).notNull(),
	ownerUserId: uuid("owner_user_id"),
}, (table) => [
	index().using("btree", table.active.asc().nullsLast().op("bool_ops")),
	uniqueIndex().using("btree", table.label.asc().nullsLast().op("text_ops")),
	index().using("btree", table.ownerUserId.asc().nullsLast().op("uuid_ops")),
	check("desks_rotation", sql`rotation = ANY (ARRAY[0, 90, 180, 270])`),
]);

export const mcpConnections = pgTable("mcp_connections", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	userId: uuid("user_id").notNull(),
	provider: text().notNull(),
	status: text().default('connected').notNull(),
	accessToken: text("access_token"),
	refreshToken: text("refresh_token"),
	expiresAt: timestamp("expires_at", { mode: 'date' }),
	scope: text(),
	notifiedExpiredAt: timestamp("notified_expired_at", { mode: 'date' }),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	headerValue: bytea("header_value"),
	accessTokenEncrypted: bytea("access_token_encrypted"),
	refreshTokenEncrypted: bytea("refresh_token_encrypted"),
}, (table) => [
	uniqueIndex().using("btree", table.userId.asc().nullsLast().op("text_ops"), table.provider.asc().nullsLast().op("text_ops")),
]);

export const usageDailyRollups = pgTable("usage_daily_rollups", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	date: date().notNull(),
	userId: uuid("user_id"),
	model: varchar({ length: 255 }).notNull(),
	purpose: varchar({ length: 255 }).notNull(),
	provider: varchar({ length: 255 }),
	tier: varchar({ length: 255 }),
	calls: integer().default(0).notNull(),
	failedCalls: integer("failed_calls").default(0).notNull(),
	retries: integer().default(0).notNull(),
	fallbacks: integer().default(0).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	inputTokens: bigint("input_tokens", { mode: "number" }).default(0).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	outputTokens: bigint("output_tokens", { mode: "number" }).default(0).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	cachedTokens: bigint("cached_tokens", { mode: "number" }).default(0).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	cacheCreationTokens: bigint("cache_creation_tokens", { mode: "number" }).default(0).notNull(),
	costUsd: numeric("cost_usd", { precision: 14, scale:  8 }).default('0').notNull(),
	uncachedCostUsd: numeric("uncached_cost_usd", { precision: 14, scale:  8 }).default('0').notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	totalLatencyMs: bigint("total_latency_ms", { mode: "number" }).default(0).notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index().using("btree", table.date.asc().nullsLast().op("date_ops")),
	uniqueIndex("usage_daily_rollups_grain_index").using("btree", table.date.asc().nullsLast().op("date_ops"), table.userId.asc().nullsLast().op("date_ops"), table.model.asc().nullsLast().op("date_ops"), table.purpose.asc().nullsLast().op("date_ops")),
	index().using("btree", table.model.asc().nullsLast().op("text_ops")),
	index().using("btree", table.userId.asc().nullsLast().op("uuid_ops")),
]);

export const activityDailyRollups = pgTable("activity_daily_rollups", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	date: date().notNull(),
	userId: uuid("user_id"),
	messagesReceived: integer("messages_received").default(0).notNull(),
	messagesSent: integer("messages_sent").default(0).notNull(),
	toolCalls: integer("tool_calls").default(0).notNull(),
	sessions: integer().default(0).notNull(),
	memorySearches: integer("memory_searches").default(0).notNull(),
	notesCreated: integer("notes_created").default(0).notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index().using("btree", table.date.asc().nullsLast().op("date_ops")),
	uniqueIndex("activity_daily_rollups_grain_index").using("btree", table.date.asc().nullsLast().op("date_ops"), table.userId.asc().nullsLast().op("date_ops")),
	index().using("btree", table.userId.asc().nullsLast().op("uuid_ops")),
]);

export const threadKicks = pgTable("thread_kicks", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	slackChannelId: varchar("slack_channel_id", { length: 255 }).notNull(),
	threadTs: varchar("thread_ts", { length: 255 }).notNull(),
	userId: uuid("user_id"),
	slackUserId: varchar("slack_user_id", { length: 255 }),
	source: varchar({ length: 255 }).notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	uniqueIndex().using("btree", table.slackChannelId.asc().nullsLast().op("text_ops"), table.threadTs.asc().nullsLast().op("text_ops")),
]);

export const toolDailyRollups = pgTable("tool_daily_rollups", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	date: date().notNull(),
	tool: varchar({ length: 255 }).notNull(),
	calls: integer().default(0).notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index().using("btree", table.date.asc().nullsLast().op("date_ops")),
	uniqueIndex("tool_daily_rollups_grain_index").using("btree", table.date.asc().nullsLast().op("date_ops"), table.tool.asc().nullsLast().op("date_ops")),
	index().using("btree", table.tool.asc().nullsLast().op("text_ops")),
]);

export const messageFeedback = pgTable("message_feedback", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	userId: uuid("user_id"),
	slackUserId: varchar("slack_user_id", { length: 255 }),
	slackUserName: varchar("slack_user_name", { length: 255 }),
	slackChannelId: varchar("slack_channel_id", { length: 255 }).notNull(),
	slackChannelName: varchar("slack_channel_name", { length: 255 }),
	messageTs: varchar("message_ts", { length: 255 }).notNull(),
	sessionKey: varchar("session_key", { length: 255 }),
	rating: varchar({ length: 255 }).notNull(),
	permalink: varchar({ length: 255 }),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index().using("btree", table.insertedAt.asc().nullsLast().op("timestamp_ops")),
	uniqueIndex("message_feedback_rater_index").using("btree", table.slackChannelId.asc().nullsLast().op("text_ops"), table.messageTs.asc().nullsLast().op("text_ops"), table.slackUserId.asc().nullsLast().op("text_ops")),
	index().using("btree", table.rating.asc().nullsLast().op("text_ops")),
	index().using("btree", table.userId.asc().nullsLast().op("uuid_ops")),
]);

export const kalafiorniaConnections = pgTable("kalafiornia_connections", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	userId: uuid("user_id").notNull(),
	email: text().notNull(),
	session: text().notNull(),
	status: text().default('connected').notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	uniqueIndex().using("btree", table.userId.asc().nullsLast().op("uuid_ops")),
]);

export const projectLinearConnections = pgTable("project_linear_connections", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	projectId: uuid("project_id").notNull(),
	apiKey: bytea("api_key"),
	status: text().default('connected').notNull(),
	linearTeamId: text("linear_team_id"),
	linearTeamName: text("linear_team_name"),
	connectedByUserId: uuid("connected_by_user_id"),
	disconnectedAt: timestamp("disconnected_at", { mode: 'date' }),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	installationId: uuid("installation_id"),
}, (table) => [
	uniqueIndex().using("btree", table.projectId.asc().nullsLast().op("uuid_ops")),
]);

export const projectKaneoConnections = pgTable("project_kaneo_connections", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	projectId: uuid("project_id").notNull(),
	workspaceId: text("workspace_id").notNull(),
	workspaceSlug: text("workspace_slug").notNull(),
	workspaceName: text("workspace_name").notNull(),
	kaneoProjectId: text("kaneo_project_id").notNull(),
	kaneoProjectSlug: text("kaneo_project_slug").notNull(),
	kaneoProjectName: text("kaneo_project_name").notNull(),
	connectedByUserId: uuid("connected_by_user_id"),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	uniqueIndex().using("btree", table.projectId.asc().nullsLast().op("uuid_ops")),
]);

export const kaneoEvents = pgTable("kaneo_events", {
	id: text().primaryKey().notNull(),
	taskId: text("task_id").notNull(),
	actorId: text("actor_id"),
	payload: jsonb().notNull(),
	status: text().default('received').notNull(),
	batchId: text("batch_id"),
	sessionId: text("session_id"),
	outcome: text(),
	receivedAt: timestamp("received_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	startedAt: timestamp("started_at", { mode: 'date' }),
}, (table) => [
	index().using("btree", table.batchId.asc().nullsLast().op("text_ops")),
	index().using("btree", table.receivedAt.asc().nullsLast().op("timestamp_ops")),
	index().using("btree", table.taskId.asc().nullsLast().op("text_ops")).where(sql`(status = 'received'::text)`),
]);

export const avSessionWatches = pgTable("av_session_watches", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	userId: uuid("user_id").notNull(),
	sessionId: text("session_id").notNull(),
	title: text(),
	channelId: text("channel_id").notNull(),
	threadTs: text("thread_ts"),
	runId: text("run_id"),
	mode: text().notNull(),
	goal: text().notNull(),
	status: text().default('active').notNull(),
	outcome: text(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	seenIdleAt: bigint("seen_idle_at", { mode: "number" }).default(0).notNull(),
	sessionStatus: text("session_status"),
	stallReported: boolean("stall_reported").default(false).notNull(),
	errors: integer().default(0).notNull(),
	checks: integer().default(0).notNull(),
	movedAt: timestamp("moved_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	activeAt: timestamp("active_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	nextCheckAt: timestamp("next_check_at", { mode: 'date' }).notNull(),
	expiresAt: timestamp("expires_at", { mode: 'date' }).notNull(),
	limitAt: timestamp("limit_at", { mode: 'date' }).notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	closedAt: timestamp("closed_at", { mode: 'date' }),
}, (table) => [
	index().using("btree", table.nextCheckAt.asc().nullsLast().op("timestamp_ops")).where(sql`(status = 'active'::text)`),
	index().using("btree", table.sessionId.asc().nullsLast().op("text_ops")),
	check("av_session_watches_mode", sql`mode = ANY (ARRAY['once'::text, 'until_done'::text])`),
	check("av_session_watches_status", sql`status = ANY (ARRAY['active'::text, 'closed'::text])`),
]);

export const linearInstallations = pgTable("linear_installations", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	organizationId: text("organization_id").notNull(),
	organizationName: text("organization_name"),
	appUserId: text("app_user_id"),
	accessToken: bytea("access_token").notNull(),
	refreshToken: bytea("refresh_token"),
	expiresAt: timestamp("expires_at", { mode: 'date' }),
	scope: text(),
	status: text().default('connected').notNull(),
	installedByUserId: uuid("installed_by_user_id"),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	uniqueIndex().using("btree", table.organizationId.asc().nullsLast().op("text_ops")),
]);

export const jobs = pgTable("jobs", {
	id: bigserial({ mode: "number" }).primaryKey().notNull(),
	kind: text().notNull(),
	args: jsonb().default({}).notNull(),
	meta: jsonb().default({}).notNull(),
	state: text().default('scheduled').notNull(),
	scheduledAt: timestamp("scheduled_at", { mode: 'date' }).notNull(),
	uniqueKey: text("unique_key"),
	attempt: integer().default(0).notNull(),
	maxAttempts: integer("max_attempts").default(3).notNull(),
	lastError: text("last_error"),
	lockedUntil: timestamp("locked_until", { mode: 'date' }),
	completedAt: timestamp("completed_at", { mode: 'date' }),
	dispatchedAt: timestamp("dispatched_at", { mode: 'date' }),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index().using("gin", table.args.asc().nullsLast().op("jsonb_ops")),
	index("jobs_due_index").using("btree", table.state.asc().nullsLast().op("timestamp_ops"), table.scheduledAt.asc().nullsLast().op("text_ops")),
	index().using("btree", table.kind.asc().nullsLast().op("text_ops")),
	uniqueIndex().using("btree", table.uniqueKey.asc().nullsLast().op("text_ops")),
]);

export const memoryBuffer = pgTable("memory_buffer", {
	id: bigserial({ mode: "number" }).primaryKey().notNull(),
	channelId: text("channel_id").notNull(),
	threadTs: text("thread_ts"),
	channelName: text("channel_name"),
	message: jsonb().notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	claimedAt: timestamp("claimed_at", { mode: 'date' }),
	attempts: integer().default(0).notNull(),
}, (table) => [
	index("memory_buffer_key_index").using("btree", table.channelId.asc().nullsLast().op("text_ops"), table.threadTs.asc().nullsLast().op("int8_ops"), table.id.asc().nullsLast().op("text_ops")),
]);

export const memoryPendingConfirmations = pgTable("memory_pending_confirmations", {
	botTs: text("bot_ts").primaryKey().notNull(),
	channelId: text("channel_id").notNull(),
	payload: jsonb().notNull(),
	expiresAt: timestamp("expires_at", { mode: 'date' }).notNull(),
});

export const agentSecrets = pgTable("agent_secrets", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	name: text().notNull(),
	value: bytea("value").notNull(),
	description: text(),
	updatedByUserId: uuid("updated_by_user_id"),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	scope: text().default('company').notNull(),
	ownerUserId: uuid("owner_user_id"),
	allowedHosts: text("allowed_hosts").array().default(sql`ARRAY[]::text[]`).notNull(),
}, (table) => [
	uniqueIndex("agent_secrets_company_name_index").using("btree", table.name.asc().nullsLast().op("text_ops")).where(sql`(scope = 'company'::text)`),
	uniqueIndex("agent_secrets_personal_name_index").using("btree", table.ownerUserId.asc().nullsLast().op("uuid_ops"), table.name.asc().nullsLast().op("text_ops")).where(sql`(scope = 'personal'::text)`),
	check("agent_secrets_name_format", sql`name ~ '^[A-Z][A-Z0-9_]{1,63}$'::text`),
	check("agent_secrets_scope", sql`((scope = 'company'::text) AND (owner_user_id IS NULL)) OR ((scope = 'personal'::text) AND (owner_user_id IS NOT NULL))`),
]);

export const users = pgTable("users", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	slackId: text("slack_id").notNull(),
	name: text(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	slackDmChannelId: text("slack_dm_channel_id").notNull(),
	email: varchar({ length: 255 }),
	soulNodeId: uuid("soul_node_id"),
	emailVerified: boolean("email_verified").default(false).notNull(),
	image: text(),
	role: text().default('user'),
	banned: boolean().default(false),
	banReason: text("ban_reason"),
	banExpires: timestamp("ban_expires", { precision: 3, mode: 'date' }),
}, (table) => [
	uniqueIndex().using("btree", table.email.asc().nullsLast().op("text_ops")),
	uniqueIndex().using("btree", table.slackId.asc().nullsLast().op("text_ops")),
	index().using("btree", table.soulNodeId.asc().nullsLast().op("uuid_ops")),
]);

export const session = pgTable("session", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	userId: uuid("user_id").notNull(),
	token: text().notNull(),
	expiresAt: timestamp("expires_at", { precision: 3, mode: 'date' }).notNull(),
	ipAddress: text("ip_address"),
	userAgent: text("user_agent"),
	createdAt: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { precision: 3, mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	impersonatedBy: uuid("impersonated_by"),
}, (table) => [
	uniqueIndex().using("btree", table.token.asc().nullsLast().op("text_ops")),
	index().using("btree", table.userId.asc().nullsLast().op("uuid_ops")),
]);

export const account = pgTable("account", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	userId: uuid("user_id").notNull(),
	accountId: text("account_id").notNull(),
	providerId: text("provider_id").notNull(),
	accessToken: text("access_token"),
	refreshToken: text("refresh_token"),
	idToken: text("id_token"),
	accessTokenExpiresAt: timestamp("access_token_expires_at", { precision: 3, mode: 'date' }),
	refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { precision: 3, mode: 'date' }),
	scope: text(),
	password: text(),
	createdAt: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { precision: 3, mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	uniqueIndex("account_provider_account_index").using("btree", table.providerId.asc().nullsLast().op("text_ops"), table.accountId.asc().nullsLast().op("text_ops")),
	index().using("btree", table.userId.asc().nullsLast().op("uuid_ops")),
]);

export const verification = pgTable("verification", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	identifier: text().notNull(),
	value: text().notNull(),
	expiresAt: timestamp("expires_at", { precision: 3, mode: 'date' }).notNull(),
	createdAt: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { precision: 3, mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index().using("btree", table.identifier.asc().nullsLast().op("text_ops")),
]);

export const proactiveThreads = pgTable("proactive_threads", {
	channelId: text("channel_id").notNull(),
	threadTs: text("thread_ts").notNull(),
	titled: boolean().default(false).notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	threadKey: text("thread_key"),
	runId: text("run_id"),
	lastPostedAt: timestamp("last_posted_at", { mode: 'date' }),
}, (table) => [
	index("proactive_threads_run_id_idx").using("btree", table.runId.asc().nullsLast().op("text_ops")).where(sql`(run_id IS NOT NULL)`),
	index("proactive_threads_thread_key_idx").using("btree", table.channelId.asc().nullsLast().op("text_ops"), table.threadKey.asc().nullsLast().op("text_ops"), table.lastPostedAt.desc().nullsFirst().op("text_ops")).where(sql`(thread_key IS NOT NULL)`),
	primaryKey({ columns: [table.channelId, table.threadTs], name: "proactive_threads_pkey"}),
]);

export const proactivePendingBindings = pgTable("proactive_pending_bindings", {
	id: bigserial({ mode: "number" }).primaryKey().notNull(),
	runId: text("run_id").notNull(),
	taskId: uuid("task_id"),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	jobId: bigint("job_id", { mode: "number" }),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index("proactive_pending_bindings_run_id_idx").using("btree", table.runId.asc().nullsLast().op("text_ops")),
]);

export const proactivePosts = pgTable("proactive_posts", {
	id: bigserial({ mode: "number" }).primaryKey().notNull(),
	channelId: text("channel_id").notNull(),
	threadKey: text("thread_key"),
	runId: text("run_id"),
	kind: text().notNull(),
	postedAt: timestamp("posted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index("proactive_posts_channel_idx").using("btree", table.channelId.asc().nullsLast().op("text_ops"), table.postedAt.desc().nullsFirst().op("text_ops")),
	index("proactive_posts_run_id_idx").using("btree", table.runId.asc().nullsLast().op("text_ops")).where(sql`(run_id IS NOT NULL)`),
]);

export const memoryPendingOps = pgTable("memory_pending_ops", {
	channelId: text("channel_id").notNull(),
	ts: text().notNull(),
	flag: jsonb(),
	ops: jsonb().default([]).notNull(),
	expiresAt: timestamp("expires_at", { mode: 'date' }).notNull(),
}, (table) => [
	primaryKey({ columns: [table.channelId, table.ts], name: "memory_pending_ops_pkey"}),
]);

export const selfReviewFindings = pgTable("self_review_findings", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	title: text().notNull(),
	problem: text().notNull(),
	expected: text().notNull(),
	summary: text(),
	category: text().notNull(),
	severity: integer().default(2).notNull(),
	status: text().default('open').notNull(),
	pullNumber: integer("pull_number"),
	pullUrl: text("pull_url"),
	sessionChannelId: text("session_channel_id"),
	sessionThreadTs: text("session_thread_ts"),
	startedAt: timestamp("started_at", { mode: 'date' }),
	resolvedAt: timestamp("resolved_at", { mode: 'date' }),
	notifiedAt: timestamp("notified_at", { mode: 'date' }),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index().using("btree", table.status.asc().nullsLast().op("text_ops")),
	check("self_review_findings_category", sql`category = ANY (ARRAY['prompt'::text, 'skill'::text, 'routine'::text, 'tool'::text])`),
	check("self_review_findings_severity", sql`(severity >= 1) AND (severity <= 3)`),
	check("self_review_findings_status", sql`status = ANY (ARRAY['open'::text, 'in_progress'::text, 'proposed'::text, 'merged'::text, 'closed'::text, 'unresolved'::text, 'dismissed'::text])`),
]);

export const selfReviewCases = pgTable("self_review_cases", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	feedbackId: uuid("feedback_id").notNull(),
	findingId: uuid("finding_id"),
	status: text().notNull(),
	reason: text(),
	question: text(),
	clarificationChannelId: text("clarification_channel_id"),
	clarificationThreadTs: text("clarification_thread_ts"),
	askedAt: timestamp("asked_at", { mode: 'date' }),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	memory: text(),
}, (table) => [
	uniqueIndex("self_review_cases_feedback_index").using("btree", table.feedbackId.asc().nullsLast().op("uuid_ops")),
	index("self_review_cases_finding_index").using("btree", table.findingId.asc().nullsLast().op("uuid_ops")),
	index().using("btree", table.status.asc().nullsLast().op("text_ops")),
	check("self_review_cases_status", sql`status = ANY (ARRAY['linked'::text, 'not_actionable'::text, 'needs_input'::text, 'asked'::text, 'expired'::text])`),
	check("self_review_cases_memory", sql`(memory IS NULL) OR (memory = ANY (ARRAY['helped'::text, 'wrong'::text, 'missing'::text, 'unrelated'::text]))`),
]);

export const nudgeDeliveries = pgTable("nudge_deliveries", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	userId: uuid("user_id").notNull(),
	kind: text().notNull(),
	period: text().notNull(),
	sent: boolean().notNull(),
	reason: text(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	uniqueIndex("nudge_deliveries_period_index").using("btree", table.userId.asc().nullsLast().op("uuid_ops"), table.kind.asc().nullsLast().op("text_ops"), table.period.asc().nullsLast().op("text_ops")),
]);

export const nudgePreferences = pgTable("nudge_preferences", {
	userId: uuid("user_id").notNull(),
	kind: text().notNull(),
	enabled: boolean().notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	primaryKey({ columns: [table.kind, table.userId], name: "nudge_preferences_pkey"}),
]);

export const channelNudges = pgTable("channel_nudges", {
	channelId: text("channel_id").primaryKey().notNull(),
	summaries: boolean().default(true).notNull(),
	lastSummaryPeriod: text("last_summary_period"),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
});

export const selfModifyLessons = pgTable("self_modify_lessons", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	pullNumber: integer("pull_number").notNull(),
	lesson: text().notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index("self_modify_lessons_inserted_at_index").using("btree", table.insertedAt.asc().nullsLast().op("timestamp_ops")),
]);

export const selfModifyMerges = pgTable("self_modify_merges", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	pullNumber: integer("pull_number").notNull(),
	headSha: text("head_sha").notNull(),
	decision: text().notNull(),
	reason: text(),
	targets: text().array().default(sql`'{}'::text[]`).notNull(),
	attempts: integer().default(0).notNull(),
	retryAt: timestamp("retry_at", { mode: 'date' }),
	mergeSha: text("merge_sha"),
	channelId: text("channel_id"),
	threadTs: text("thread_ts"),
	findingId: uuid("finding_id"),
	targetSource: text("target_source"),
	targetTitle: text("target_title"),
	targetProblem: text("target_problem"),
	targetExpected: text("target_expected"),
	verdict: text(),
	mergedAt: timestamp("merged_at", { mode: 'date' }),
	liveAt: timestamp("live_at", { mode: 'date' }),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	uniqueIndex("self_modify_merges_head_index").using("btree", table.pullNumber.asc().nullsLast().op("int4_ops"), table.headSha.asc().nullsLast().op("text_ops")),
	index("self_modify_merges_merged_at_index").using("btree", table.mergedAt.asc().nullsLast().op("timestamp_ops")),
	check("self_modify_merges_decision", sql`decision = ANY (ARRAY['merging'::text, 'merged'::text, 'retry'::text, 'blocked'::text, 'skipped'::text])`),
	check("self_modify_merges_verdict", sql`(verdict IS NULL) OR (verdict = ANY (ARRAY['fixed'::text, 'still_broken'::text, 'unclear'::text]))`),
]);

export const selfModifyRehearsals = pgTable("self_modify_rehearsals", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	mergeId: uuid("merge_id").notNull(),
	userId: uuid("user_id").notNull(),
	channelId: text("channel_id"),
	evidenceLink: text("evidence_link"),
	scenario: jsonb(),
	status: text().default('pending').notNull(),
	sessionId: text("session_id"),
	startAttempts: integer("start_attempts").default(0).notNull(),
	transcript: jsonb(),
	verdict: text(),
	reason: text(),
	startedAt: timestamp("started_at", { mode: 'date' }),
	finishedAt: timestamp("finished_at", { mode: 'date' }),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index("self_modify_rehearsals_merge_index").using("btree", table.mergeId.asc().nullsLast().op("uuid_ops")),
	index("self_modify_rehearsals_status_index").using("btree", table.status.asc().nullsLast().op("text_ops")),
	check("self_modify_rehearsals_status", sql`status = ANY (ARRAY['pending'::text, 'running'::text, 'done'::text, 'failed'::text])`),
	check("self_modify_rehearsals_verdict", sql`(verdict IS NULL) OR (verdict = ANY (ARRAY['fixed'::text, 'still_broken'::text, 'unclear'::text]))`),
]);

export const selfModifyReviews = pgTable("self_modify_reviews", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	sessionId: text("session_id").notNull(),
	diffHash: text("diff_hash").notNull(),
	verdict: text().notNull(),
	findings: text().default('').notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index("self_modify_reviews_session_index").using("btree", table.sessionId.asc().nullsLast().op("text_ops"), table.insertedAt.asc().nullsLast().op("timestamp_ops")),
	check("self_modify_reviews_verdict", sql`verdict = ANY (ARRAY['approve'::text, 'request_changes'::text])`),
]);

export const selfModifyPulls = pgTable("self_modify_pulls", {
	pullNumber: integer("pull_number").primaryKey().notNull(),
	branch: text().notNull(),
	sessionId: text("session_id").notNull(),
	status: text().default('open').notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	closedAt: timestamp("closed_at", { mode: 'date' }),
	learnedAt: timestamp("learned_at", { mode: 'date' }),
	learnAttempts: integer("learn_attempts").default(0).notNull(),
	headSha: text("head_sha"),
	description: text(),
	requestedByUserId: uuid("requested_by_user_id"),
	reviewVerdict: text("review_verdict"),
	originChannelId: text("origin_channel_id"),
	originThreadTs: text("origin_thread_ts"),
}, (table) => [
	index().using("btree", table.status.asc().nullsLast().op("text_ops")),
	check("self_modify_pulls_status", sql`status = ANY (ARRAY['open'::text, 'closed'::text])`),
	check("self_modify_pulls_review_verdict", sql`(review_verdict IS NULL) OR (review_verdict = ANY (ARRAY['approve'::text, 'overridden'::text]))`),
]);

export const agentSettings = pgTable("agent_settings", {
	key: text().primaryKey().notNull(),
	value: text().notNull(),
	updatedByUserId: uuid("updated_by_user_id"),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
});

export const agentTasks = pgTable("agent_tasks", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	ownerUserId: uuid("owner_user_id").notNull(),
	title: text().notNull(),
	goal: text().notNull(),
	successCriteria: text("success_criteria").notNull(),
	plan: text(),
	channelId: text("channel_id").notNull(),
	threadTs: text("thread_ts"),
	readableLevels: text("readable_levels").array().notNull(),
	writeAccess: text("write_access").array().notNull(),
	status: text().default('active').notNull(),
	checkEveryMinutes: integer("check_every_minutes").notNull(),
	nextCheckAt: timestamp("next_check_at", { mode: 'date' }),
	deadline: timestamp({ mode: 'date' }),
	checks: integer().default(0).notNull(),
	jobId: bigint("job_id", { mode: "number" }),
	outcome: text(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	closedAt: timestamp("closed_at", { mode: 'date' }),
	maxChecks: integer("max_checks"),
	maxCostUsd: numeric("max_cost_usd", { precision: 10, scale:  2 }),
}, (table) => [
	index("agent_tasks_status_index").using("btree", table.status.asc().nullsLast().op("text_ops")),
	index("agent_tasks_thread_index").using("btree", table.channelId.asc().nullsLast().op("text_ops"), table.threadTs.asc().nullsLast().op("text_ops")),
	check("agent_tasks_status", sql`status = ANY (ARRAY['active'::text, 'blocked'::text, 'done'::text, 'cancelled'::text, 'failed'::text])`),
]);

export const agentTaskUpdates = pgTable("agent_task_updates", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	taskId: uuid("task_id").notNull(),
	content: text().notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index("agent_task_updates_task_index").using("btree", table.taskId.asc().nullsLast().op("uuid_ops"), table.insertedAt.asc().nullsLast().op("timestamp_ops")),
]);

export const sentDms = pgTable("sent_dms", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	taskId: uuid("task_id"),
	senderUserId: uuid("sender_user_id"),
	recipientUserId: uuid("recipient_user_id").notNull(),
	channelId: text("channel_id").notNull(),
	messageTs: text("message_ts").notNull(),
	text: text().notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	originChannelId: text("origin_channel_id"),
	originThreadTs: text("origin_thread_ts"),
}, (table) => [
	index("sent_dms_channel_index").using("btree", table.channelId.asc().nullsLast().op("text_ops"), table.insertedAt.asc().nullsLast().op("timestamp_ops")),
	index("sent_dms_origin_index").using("btree", table.originChannelId.asc().nullsLast().op("text_ops"), table.originThreadTs.asc().nullsLast().op("text_ops"), table.insertedAt.asc().nullsLast().op("timestamp_ops")).where(sql`(origin_thread_ts IS NOT NULL)`),
	index("sent_dms_task_index").using("btree", table.taskId.asc().nullsLast().op("uuid_ops")),
]);

export const capabilityRequests = pgTable("capability_requests", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	taskId: uuid("task_id"),
	requestedByUserId: uuid("requested_by_user_id").notNull(),
	title: text().notNull(),
	description: text().notNull(),
	reason: text().notNull(),
	channelId: text("channel_id").notNull(),
	threadTs: text("thread_ts").notNull(),
	messageTs: text("message_ts"),
	status: text().default('pending').notNull(),
	decidedByUserId: uuid("decided_by_user_id"),
	decidedAt: timestamp("decided_at", { mode: 'date' }),
	pullNumber: integer("pull_number"),
	pullUrl: text("pull_url"),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index("capability_requests_status_index").using("btree", table.status.asc().nullsLast().op("text_ops")),
	check("capability_requests_status", sql`status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'merged'::text, 'closed'::text])`),
]);

export const selfReviewSessions = pgTable("self_review_sessions", {
	sessionKey: text("session_key").primaryKey().notNull(),
	judgedUntil: timestamp("judged_until", { mode: 'date' }).notNull(),
	verdict: text().notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	check("self_review_sessions_verdict", sql`verdict = ANY (ARRAY['satisfied'::text, 'unsatisfied'::text, 'unclear'::text, 'skipped'::text])`),
]);

export const sandboxFiles = pgTable("sandbox_files", {
	sessionId: text("session_id").notNull(),
	path: text().notNull(),
	content: bytea("content").notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index("sandbox_files_inserted_at_index").using("btree", table.insertedAt.asc().nullsLast().op("timestamp_ops")),
	primaryKey({ columns: [table.sessionId, table.path], name: "sandbox_files_pkey"}),
]);

export const githubInstallations = pgTable("github_installations", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	id: bigint({ mode: "number" }).primaryKey().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	accountId: bigint("account_id", { mode: "number" }).notNull(),
	accountLogin: text("account_login").notNull(),
	accountType: text("account_type").notNull(),
	repositorySelection: text("repository_selection").notNull(),
	suspendedAt: timestamp("suspended_at", { mode: 'date' }),
	installedByUserId: uuid("installed_by_user_id"),
	syncedAt: timestamp("synced_at", { mode: 'date' }),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
]);

export const githubRepositories = pgTable("github_repositories", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	id: bigint({ mode: "number" }).primaryKey().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	installationId: bigint("installation_id", { mode: "number" }).notNull(),
	fullName: text("full_name").notNull(),
	private: boolean().notNull(),
	defaultBranch: text("default_branch").notNull(),
	archived: boolean().default(false).notNull(),
	backfilledAt: timestamp("backfilled_at", { mode: 'date' }),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	uniqueIndex("github_repositories_full_name_index").using("btree", sql`lower(full_name)`),
	index().using("btree", table.installationId.asc().nullsLast().op("int8_ops")),
]);

export const githubAccounts = pgTable("github_accounts", {
	userId: uuid("user_id").primaryKey().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	githubUserId: bigint("github_user_id", { mode: "number" }).notNull(),
	login: text().notNull(),
	emails: text().array().default(sql`ARRAY[]::text[]`).notNull(),
	accessToken: bytea("access_token").notNull(),
	refreshToken: bytea("refresh_token"),
	expiresAt: timestamp("expires_at", { mode: 'date' }),
	refreshExpiresAt: timestamp("refresh_expires_at", { mode: 'date' }),
	status: text().default('connected').notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	uniqueIndex().using("btree", table.githubUserId.asc().nullsLast().op("int8_ops")),
]);

export const githubCommits = pgTable("github_commits", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	repositoryId: bigint("repository_id", { mode: "number" }).notNull(),
	sha: text().notNull(),
	branches: text().array().default(sql`ARRAY[]::text[]`).notNull(),
	authorLogin: text("author_login"),
	authorEmail: text("author_email"),
	authorName: text("author_name"),
	authoredAt: timestamp("authored_at", { mode: 'date' }).notNull(),
	message: text().notNull(),
	url: text().notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	committedAt: timestamp("committed_at", { mode: 'date' }),
}, (table) => [
	index("github_commits_author_email_index").using("btree", sql`lower(author_email)`, sql`authored_at`),
	index("github_commits_author_login_index").using("btree", sql`lower(author_login)`, sql`authored_at`),
	index().using("btree", table.authoredAt.asc().nullsLast().op("timestamp_ops")),
	index("github_commits_landed_at_index").using("btree", sql`COALESCE(committed_at, authored_at)`),
	primaryKey({ columns: [table.repositoryId, table.sha], name: "github_commits_pkey"}),
]);

export const projectGithubRepositories = pgTable("project_github_repositories", {
	projectId: uuid("project_id").notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	repositoryId: bigint("repository_id", { mode: "number" }).notNull(),
	linkedByUserId: uuid("linked_by_user_id"),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	primaryKey({ columns: [table.projectId, table.repositoryId], name: "project_github_repositories_pkey"}),
]);

export const projectGithubBoards = pgTable("project_github_boards", {
	projectId: uuid("project_id").notNull(),
	boardNodeId: text("board_node_id").notNull(),
	ownerLogin: text("owner_login").notNull(),
	number: integer().notNull(),
	title: text().notNull(),
	linkedByUserId: uuid("linked_by_user_id"),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	primaryKey({ columns: [table.projectId, table.boardNodeId], name: "project_github_boards_pkey"}),
]);

export const welcomeMessages = pgTable("welcome_messages", {
	slackId: text("slack_id").primaryKey().notNull(),
	status: text().notNull(),
	reason: text(),
	userId: uuid("user_id"),
	channelId: text("channel_id"),
	messageTs: text("message_ts"),
	scheduledFor: timestamp("scheduled_for", { mode: 'date' }),
	sentAt: timestamp("sent_at", { mode: 'date' }),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	check("welcome_messages_status", sql`status = ANY (ARRAY['scheduled'::text, 'sent'::text, 'skipped'::text])`),
]);

export const recurringJobRecords = pgTable("recurring_job_records", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	reminderId: uuid("reminder_id").notNull(),
	recordKey: text("record_key").notNull(),
	label: text().default('').notNull(),
	status: text().default('active').notNull(),
	data: jsonb().default({}).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index("recurring_job_records_reminder_idx").using("btree", table.reminderId.asc().nullsLast().op("uuid_ops")),
	unique("recurring_job_records_reminder_id_record_key_key").on(table.reminderId, table.recordKey),
]);

export const recurringJobEvents = pgTable("recurring_job_events", {
	id: bigserial({ mode: "number" }).primaryKey().notNull(),
	reminderId: uuid("reminder_id").notNull(),
	recordKey: text("record_key"),
	kind: text().notNull(),
	summary: text().notNull(),
	data: jsonb().default({}).notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index("recurring_job_events_lookup_idx").using("btree", table.reminderId.asc().nullsLast().op("uuid_ops"), table.recordKey.asc().nullsLast().op("text_ops"), table.insertedAt.desc().nullsFirst().op("timestamp_ops")),
]);

export const costLimitStops = pgTable("cost_limit_stops", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	ownerUserId: uuid("owner_user_id").notNull(),
	recurringReminderId: uuid("recurring_reminder_id"),
	taskId: uuid("task_id"),
	channelId: text("channel_id").notNull(),
	threadTs: text("thread_ts"),
	messageTs: text("message_ts"),
	limitUsd: numeric("limit_usd", { precision: 10, scale:  2 }).notNull(),
	spentUsd: numeric("spent_usd", { precision: 10, scale:  2 }).notNull(),
	status: text().default('pending').notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index("cost_limit_stops_thread_idx").using("btree", table.channelId.asc().nullsLast().op("text_ops"), table.status.asc().nullsLast().op("text_ops")),
	check("cost_limit_stops_status_check", sql`status = ANY (ARRAY['pending'::text, 'raised'::text, 'once'::text, 'left'::text])`),
	check("cost_limit_stops_check", sql`((recurring_reminder_id IS NULL) <> (task_id IS NULL))`),
]);

export const jobProposals = pgTable("job_proposals", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	kind: text().notNull(),
	status: text().default('pending').notNull(),
	ownerUserId: uuid("owner_user_id").notNull(),
	channelId: text("channel_id").notNull(),
	threadTs: text("thread_ts"),
	messageTs: text("message_ts"),
	draft: jsonb().notNull(),
	revision: integer().default(0).notNull(),
	createdEntityId: uuid("created_entity_id"),
	decidedByUserId: uuid("decided_by_user_id"),
	decidedAt: timestamp("decided_at", { mode: 'date' }),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index("job_proposals_owner_idx").using("btree", table.ownerUserId.asc().nullsLast().op("uuid_ops"), table.status.asc().nullsLast().op("text_ops")),
	uniqueIndex("job_proposals_pending_key").using("btree", table.ownerUserId.asc().nullsLast().op("uuid_ops"), table.channelId.asc().nullsLast().op("text_ops"), table.threadTs.asc().nullsLast().op("text_ops")).where(sql`(status = 'pending'::text)`),
	index("job_proposals_thread_idx").using("btree", table.channelId.asc().nullsLast().op("text_ops"), table.threadTs.asc().nullsLast().op("text_ops"), table.status.asc().nullsLast().op("text_ops")),
	check("job_proposals_kind_check", sql`kind = ANY (ARRAY['recurring'::text, 'task'::text])`),
	check("job_proposals_status_check", sql`status = ANY (ARRAY['pending'::text, 'created'::text, 'cancelled'::text])`),
]);

export const absences = pgTable("absences", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	userId: uuid("user_id").notNull(),
	startDate: date("start_date").notNull(),
	endDate: date("end_date").notNull(),
	kind: text().notNull(),
	details: text().default('').notNull(),
	access: varchar({ length: 255 }).array().default(sql`ARRAY['internal']::varchar[]`).notNull(),
	source: text().default('tool').notNull(),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index("absences_access_gin_idx").using("gin", table.access.asc().nullsLast().op("array_ops")),
	index("absences_dates_idx").using("btree", table.startDate.asc().nullsLast().op("date_ops"), table.endDate.asc().nullsLast().op("date_ops")),
	index("absences_user_dates_idx").using("btree", table.userId.asc().nullsLast().op("uuid_ops"), table.startDate.asc().nullsLast().op("date_ops"), table.endDate.asc().nullsLast().op("date_ops")),
	check("absences_kind", sql`kind = ANY (ARRAY['off'::text, 'working_away'::text])`),
	check("absences_access", sql`cardinality(access) > 0`),
	check("absences_range", sql`end_date >= start_date`),
]);

export const holidayPlans = pgTable("holiday_plans", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	userId: uuid("user_id").notNull(),
	period: date().notNull(),
	status: text().notNull(),
	note: text(),
	askedOn: date("asked_on"),
	recheckOn: date("recheck_on"),
	insertedAt: timestamp("inserted_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
	updatedAt: timestamp("updated_at", { mode: 'date' }).default(sql`timezone('UTC'::text, now())`).notNull(),
}, (table) => [
	index("holiday_plans_period_idx").using("btree", table.period.asc().nullsLast().op("date_ops")),
	unique("holiday_plans_user_period").on(table.userId, table.period),
	check("holiday_plans_status", sql`status = ANY (ARRAY['asked'::text, 'reasked'::text, 'planned'::text, 'working'::text, 'off'::text, 'unsure'::text, 'declined'::text])`),
]);
