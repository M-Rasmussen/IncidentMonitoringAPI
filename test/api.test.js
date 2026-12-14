const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

// Set before requiring the app: these are read at module load.
process.env.OPENAI_API_KEY = "test-key";
process.env.AI_SUMMARY_ENABLED = "true";
process.env.MAX_AI_SUMMARIES_PER_DAY = "3";

const db = require("../src/config/db");

const LEVEL = "Level must be one of: info, warn, error, critical";
const valid = { service: "api", level: "info", message: "hello" };
const aiResult = { summary: "s", possibleCause: "c", suggestedSteps: ["one", "two"] };

let api;
let openai;
let url;
let queries;
let aiRequests = 0;
let respond; // Per-test fake database: (sql, params) => rows

// Every query is faked, so the pool never opens a connection.
db.query = async (sql, params) => {
  const text = sql.replace(/\s+/g, " ").trim();
  queries.push({ text, params });
  return { rows: respond(text, params) };
};

async function listen(server) {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

test.before(async () => {
  openai = http.createServer((req, res) => {
    aiRequests++;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      choices: [{ message: { role: "assistant", content: JSON.stringify(aiResult) } }]
    }));
  });
  process.env.OPENAI_BASE_URL = await listen(openai);

  api = http.createServer(require("../src/app"));
  url = await listen(api);
});

test.after(() => {
  for (const server of [api, openai]) {
    server.close();
    server.closeAllConnections();
  }
});

test.beforeEach(() => {
  queries = [];
  respond = () => [];
});

async function request(method, path, body) {
  const res = await fetch(url + path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });

  return { status: res.status, body: await res.json() };
}

// Inserts echo their values back; other queries return the rows given here.
function fakeInserts({ recentErrors = [], openAlerts = [] } = {}) {
  respond = (sql, p) => {
    if (sql.startsWith("INSERT INTO events")) {
      return [{ id: 7, service: p[0], level: p[1], message: p[2], metadata: p[3] }];
    }
    if (sql.startsWith("INSERT INTO alerts")) {
      return [{ id: 1, service: p[0], type: p[1], signature: p[2], message: p[3], event_id: p[4] }];
    }
    if (sql.startsWith("UPDATE alerts")) return [{ id: p[2], message: p[0], event_id: p[1] }];
    if (sql.startsWith("SELECT * FROM events")) return recentErrors;
    if (sql.startsWith("SELECT * FROM alerts")) return openAlerts;
    throw new Error(`Unexpected query: ${sql}`);
  };
}

const invalidCases = [
  ["missing fields", {}, { service: ["Required"], level: [LEVEL], message: ["Required"] }],
  ["empty strings", { ...valid, service: "", message: "" }, { service: ["Service is required"], message: ["Message is required"] }],
  ["wrong string type", { ...valid, service: 1 }, { service: ["Expected string, received number"] }],
  ["null string", { ...valid, service: null }, { service: ["Expected string, received null"] }],
  ["empty array as string", { ...valid, message: [] }, { message: ["Expected string, received array"] }],
  ["unknown level", { ...valid, level: "fatal" }, { level: [LEVEL] }],
  ["array metadata", { ...valid, metadata: [] }, { metadata: ["Expected object, received array"] }],
  ["null metadata", { ...valid, metadata: null }, { metadata: ["Expected object, received null"] }]
];

for (const [name, input, fieldErrors] of invalidCases) {
  test(`rejects ${name}`, async () => {
    assert.deepEqual(await request("POST", "/api/events", input), {
      status: 400,
      body: { error: "Validation failed", details: { formErrors: [], fieldErrors } }
    });
    assert.equal(queries.length, 0);
  });
}

test("rejects a non-object body", async () => {
  assert.deepEqual(await request("POST", "/api/events", []), {
    status: 400,
    body: {
      error: "Validation failed",
      details: { formErrors: ["Expected object, received array"], fieldErrors: {} }
    }
  });
});

test("stores a valid event, keeping metadata and dropping unknown fields", async () => {
  fakeInserts();
  const metadata = { region: "us", nested: { codes: [1, null] } };

  assert.deepEqual(await request("POST", "/api/events", { ...valid, metadata, extra: true }), {
    status: 201,
    body: { event: { id: 7, ...valid, metadata }, alert: null }
  });
  assert.deepEqual(queries.map(q => q.params), [["api", "info", "hello", metadata]]);
});

test("a critical event opens an alert", async () => {
  fakeInserts();
  const { body } = await request("POST", "/api/events", { ...valid, level: "critical" });

  assert.deepEqual(body.alert, {
    id: 1,
    service: "api",
    type: "critical_event",
    signature: "hello",
    message: "Critical event detected: hello",
    event_id: 7
  });
});

test("a repeated critical event updates the open alert", async () => {
  fakeInserts({ openAlerts: [{ id: 42, event_id: 1 }] });
  const { body } = await request("POST", "/api/events", { ...valid, level: "critical" });

  assert.equal(body.alert.id, 42);
  assert.ok(!queries.some(q => q.text.startsWith("INSERT INTO alerts")));
});

test("errors open a rate alert only from the fifth in the window", async () => {
  fakeInserts({ recentErrors: Array(4).fill({}) });
  assert.equal((await request("POST", "/api/events", { ...valid, level: "error" })).body.alert, null);

  fakeInserts({ recentErrors: Array(5).fill({}) });
  const { body } = await request("POST", "/api/events", { ...valid, level: "error" });
  assert.equal(body.alert.type, "error_rate");
  assert.equal(body.alert.signature, "api:error_rate:60s");
});

test("query-string filters and pagination reach the database", async () => {
  respond = () => [{ id: 1 }];

  assert.deepEqual(await request("GET", "/api/events?service=a%20b&level=error&page=3&limit=5"), {
    status: 200,
    body: { data: [{ id: 1 }], pagination: { page: 3, limit: 5 } }
  });
  assert.deepEqual(queries[0].params, ["a b", "error", 5, 10]);

  await request("GET", "/api/alerts?service=api&status=open&type=error_rate");
  assert.deepEqual(queries[1].params, ["api", "open", "error_rate", 10, 0]);
});

test("resolving an unknown alert returns 404", async () => {
  assert.deepEqual(await request("PATCH", "/api/alerts/9/resolve"), {
    status: 404,
    body: { error: "Alert not found" }
  });
});

test("AI summaries are generated, stored, reused, then rate limited", async () => {
  let alert = { id: 5, service: "api", ai_generated_at: null };
  respond = (sql, p) => {
    if (sql.startsWith("SELECT * FROM alerts")) return [alert];
    if (sql.startsWith("SELECT * FROM events")) return [valid];
    alert = { ...alert, ai_summary: p[0], ai_possible_cause: p[1], ai_suggested_steps: p[2], ai_generated_at: "now" };
    return [alert];
  };
  const expected = {
    status: 200,
    body: { id: 5, service: "api", ai_summary: "s", ai_possible_cause: "c", ai_suggested_steps: "one\ntwo", ai_generated_at: "now" }
  };

  assert.deepEqual(await request("POST", "/api/alerts/5/ai-summary"), expected);
  assert.deepEqual(await request("POST", "/api/alerts/5/ai-summary"), expected);
  assert.equal(aiRequests, 1);

  process.env.AI_SUMMARY_ENABLED = "false";
  alert = { ...alert, ai_generated_at: null };
  assert.deepEqual(await request("POST", "/api/alerts/5/ai-summary"), {
    status: 400,
    body: { error: "AI summaries disabled" }
  });

  assert.deepEqual(await request("POST", "/api/alerts/5/ai-summary"), {
    status: 429,
    body: { error: "Daily AI summary limit reached. Please try again later." }
  });
});

test("pg accepts a Neon URL and verifies its certificate", () => {
  const { Client } = require("pg");
  const client = new Client({
    connectionString: "postgresql://u:p@ep-x-pooler.us-east-2.aws.neon.tech/db?sslmode=require&channel_binding=require"
  });

  assert.equal(client.host, "ep-x-pooler.us-east-2.aws.neon.tech");
  assert.ok(client.ssl);
  assert.notEqual(client.ssl.rejectUnauthorized, false);
});
