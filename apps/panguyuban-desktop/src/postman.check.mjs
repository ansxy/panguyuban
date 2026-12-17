import assert from "node:assert/strict";
import { parsePostmanCollection, parsePostmanEnvironment, slugify } from "./postman.ts";

// slugify
assert.equal(slugify("User Auth / Login!"), "user-auth-login");
assert.equal(slugify("   "), "untitled");

// Nested Postman v2.1 collection with vars, pathParams, query dedup, auth, body modes, examples, scripts
const sampleCollection = {
  info: {
    name: "Payments API",
    description: "Core billing endpoints",
    schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
  },
  auth: {
    type: "bearer",
    bearer: [{ key: "token", value: "{{collectionToken}}", type: "string" }],
  },
  variable: [
    { key: "baseUrl", value: "https://api.example.com" },
    { key: "disabledVar", value: "nope", disabled: true },
  ],
  event: [
    { listen: "prerequest", script: { exec: ["console.log('col pre')"] } },
  ],
  item: [
    {
      name: "Users",
      description: "User management",
      auth: {
        type: "apikey",
        apikey: [
          { key: "key", value: "X-API-Key" },
          { key: "value", value: "{{apiKey}}" },
          { key: "in", value: "header" },
        ],
      },
      item: [
        {
          name: "Nested",
          item: [
            {
              name: "Get User",
              event: [{ listen: "test", script: { exec: ["pm.test('ok', () => {})"] } }],
              request: {
                method: "GET",
                description: "Fetch one user",
                url: {
                  raw: "{{baseUrl}}/users/:userId?page=1&limit=10",
                  query: [
                    { key: "page", value: "1", description: "Page number" },
                    { key: "limit", value: "10", disabled: true },
                  ],
                  variable: [{ key: "userId", value: "42", description: "User ID" }],
                },
                header: [{ key: "Accept", value: "application/json" }],
              },
              response: [
                {
                  name: "200 Found",
                  status: "OK",
                  code: 200,
                  header: [{ key: "Content-Type", value: "application/json" }],
                  body: '{"id":42,"name":"Ada"}',
                  originalRequest: {
                    method: "GET",
                    url: { raw: "{{baseUrl}}/users/42" },
                    header: [{ key: "Accept", value: "application/json" }],
                  },
                },
              ],
            },
          ],
        },
      ],
    },
    {
      name: "Upload Avatar",
      request: {
        method: "POST",
        auth: { type: "noauth" },
        url: "{{baseUrl}}/avatar",
        body: {
          mode: "formdata",
          formdata: [
            { key: "label", value: "profile", type: "text" },
            { key: "file", src: "/tmp/avatar.png", type: "file" },
          ],
        },
      },
    },
    {
      name: "GraphQL Query",
      request: {
        method: "POST",
        auth: {
          type: "basic",
          basic: [
            { key: "username", value: "admin" },
            { key: "password", value: "{{adminPass}}" },
          ],
        },
        url: "{{baseUrl}}/graphql",
        body: {
          mode: "graphql",
          graphql: {
            query: "query { viewer { id } }",
            variables: '{"limit":5}',
          },
        },
      },
    },
    {
      name: "Form Login",
      request: {
        method: "POST",
        url: "{{baseUrl}}/oauth/token",
        body: {
          mode: "urlencoded",
          urlencoded: [{ key: "grant_type", value: "client_credentials" }],
        },
      },
    },
    {
      name: "Create Charge",
      request: {
        method: "POST",
        url: "{{baseUrl}}/charges",
        body: {
          mode: "raw",
          raw: '{"amount":100,"token":"{{token}}"}',
          options: { raw: { language: "json" } },
        },
      },
    },
  ],
};

const parsed = parsePostmanCollection(JSON.stringify(sampleCollection));
assert.equal(parsed.meta.name, "Payments API");
assert.equal(parsed.meta.description, "Core billing endpoints");
assert.deepEqual(parsed.meta.auth, { type: "bearer", token: "{{collectionToken}}" });
assert.equal(parsed.meta.variables.length, 2);
assert.equal(parsed.meta.variables[1].enabled, false);
assert.deepEqual(parsed.meta.scripts?.prerequest, ["console.log('col pre')"]);

// Nested folders preserved
assert.equal(parsed.folders.length, 1);
const usersFolder = parsed.folders[0];
assert.equal(usersFolder.meta.name, "Users");
assert.deepEqual(usersFolder.meta.auth, {
  type: "apikey",
  key: "X-API-Key",
  value: "{{apiKey}}",
  addTo: "header",
});
assert.equal(usersFolder.folders.length, 1);
const nestedFolder = usersFolder.folders[0];
assert.equal(nestedFolder.requests.length, 1);

// Get User request: {{baseUrl}} and :userId preserved, ?query stripped because url.query[] exists
const getUser = nestedFolder.requests[0].item;
assert.equal(getUser.url, "{{baseUrl}}/users/:userId");
assert.deepEqual(getUser.auth, { type: "inherit" });
assert.equal(getUser.params.length, 2);
assert.equal(getUser.params[0].key, "page");
assert.equal(getUser.params[0].enabled, true);
assert.equal(getUser.params[1].enabled, false);
assert.deepEqual(getUser.pathParams, [{ key: "userId", value: "42", enabled: true, description: "User ID" }]);
assert.deepEqual(getUser.scripts?.test, ["pm.test('ok', () => {})"]);

// Saved example preserved
assert.equal(getUser.examples.length, 1);
assert.equal(getUser.examples[0].name, "200 Found");
assert.equal(getUser.examples[0].status, 200);
assert.equal(getUser.examples[0].body, '{"id":42,"name":"Ada"}');
assert.equal(getUser.examples[0].originalRequest?.url, "{{baseUrl}}/users/42");

// Root requests body modes & auth
assert.equal(parsed.requests.length, 4);
const [upload, gql, formLogin, charge] = parsed.requests.map((r) => r.item);
assert.deepEqual(upload.auth, { type: "none" });
assert.equal(upload.body.mode, "formdata");
assert.deepEqual(upload.body.rows[1], { key: "file", value: "/tmp/avatar.png", kind: "file", enabled: true });

assert.deepEqual(gql.auth, { type: "basic", username: "admin", password: "{{adminPass}}" });
assert.deepEqual(gql.body, { mode: "graphql", query: "query { viewer { id } }", variables: '{"limit":5}' });

assert.equal(formLogin.body.mode, "urlencoded");
assert.equal(formLogin.body.rows[0].key, "grant_type");

assert.deepEqual(charge.body, { mode: "raw", language: "json", raw: '{"amount":100,"token":"{{token}}"}' });

// Environment import
const prodEnv = parsePostmanEnvironment(
  JSON.stringify({
    name: "Production API",
    values: [
      { key: "baseUrl", value: "https://prod.example.com", enabled: true, type: "default" },
      { key: "apiKey", value: "secret_123", enabled: true, type: "secret" },
      { key: "unused", value: "x", enabled: false },
    ],
  })
);
assert.equal(prodEnv.name, "Production API");
assert.equal(prodEnv.color, "red");
assert.equal(prodEnv.isProtected, true);
assert.equal(prodEnv.variables[1].secret, true);
assert.equal(prodEnv.variables[2].enabled, false);

const devEnv = parsePostmanEnvironment(JSON.stringify({ name: "Local Dev", values: [] }));
assert.equal(devEnv.color, "none");
assert.equal(devEnv.isProtected, false);

// Structured Postman v2.1 url object omitting url.raw
const structuredUrlCol = parsePostmanCollection(
  JSON.stringify({
    info: { name: "OpenAPI Export" },
    item: [
      {
        name: "Get Item",
        request: {
          method: "GET",
          url: {
            protocol: "https",
            host: ["api", "example", "com"],
            port: "8443",
            path: ["v1", "items", ":id"],
            variable: [{ key: "id", value: "9" }],
          },
        },
      },
    ],
  })
);
assert.equal(structuredUrlCol.requests[0].item.url, "https://api.example.com:8443/v1/items/:id");

// Wrapped Postman API envelopes + UTF-8 BOM + enabled:false on collection vars
const wrappedCol = parsePostmanCollection(
  "\uFEFF" +
    JSON.stringify({
      collection: {
        info: { name: "Wrapped API" },
        variable: [{ key: "offVar", value: "x", enabled: false }],
        item: [],
      },
    })
);
assert.equal(wrappedCol.meta.name, "Wrapped API");
assert.equal(wrappedCol.meta.variables[0].enabled, false);

const wrappedEnv = parsePostmanEnvironment(
  "\uFEFF" +
    JSON.stringify({
      environment: {
        name: "Staging",
        values: [{ key: "host", value: "stg.example.com", enabled: true }],
      },
    })
);
assert.equal(wrappedEnv.name, "Staging");
assert.equal(wrappedEnv.variables[0].value, "stg.example.com");

// Invalid inputs throw
assert.throws(() => parsePostmanCollection("{}"), /No item list|no item list/i);
assert.throws(() => parsePostmanEnvironment("{}"), /Not a Postman environment/i);

console.log("postman: ok");
