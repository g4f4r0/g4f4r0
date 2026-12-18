import type { JsonValue } from "apps";
import type { OpenapiToolNamesOptions } from "apps/openapi";

// Google publishes the Gmail API as a Discovery document, not OpenAPI. This is APIs.guru's
// maintained OpenAPI conversion of that document (unofficial). Its oauth2 schemes are
// implicit-flow descriptions, so bearer schemes of the same names carry the access token instead.
//
// That conversion turns Discovery mediaUpload.accept ("message/*") into request content types on
// the metadata paths. Those paths accept a JSON Message or Draft, whose raw field is the RFC 2822
// message as base64url and whose threadId keeps a reply in its thread. Posting the raw bytes to
// the metadata path is HTTP 400, and the upload path cannot carry threadId.

const jsonResource = (schema: "Message" | "Draft"): JsonValue => ({
  required: true,
  content: {
    "application/json": {
      schema: { $ref: `#/components/schemas/${schema}` },
    },
  },
});

const body = (pointer: string, schema: "Message" | "Draft") => ({
  op: "replace" as const,
  path: pointer,
  value: jsonResource(schema),
});

export const options = {
  source: { url: "https://api.apis.guru/v2/specs/googleapis.com/gmail/v1/openapi.json" },
  allowedOrigin: "https://gmail.googleapis.com",
  securitySchemes: {
    Oauth2c: { type: "http", scheme: "bearer" },
    Oauth2: { type: "http", scheme: "bearer" },
  },
  methods: {
    oauth: [
      { scheme: "Oauth2c", field: "access_token", part: "value", prefix: "" },
      { scheme: "Oauth2", field: "access_token", part: "value", prefix: "" },
    ],
  },
  oauth: [],
  patches: [
    body("/paths/~1gmail~1v1~1users~1{userId}~1messages~1send/post/requestBody", "Message"),
    body("/paths/~1gmail~1v1~1users~1{userId}~1messages/post/requestBody", "Message"),
    body("/paths/~1gmail~1v1~1users~1{userId}~1messages~1import/post/requestBody", "Message"),
    body("/paths/~1gmail~1v1~1users~1{userId}~1drafts/post/requestBody", "Draft"),
    body("/paths/~1gmail~1v1~1users~1{userId}~1drafts~1send/post/requestBody", "Draft"),
    body("/paths/~1gmail~1v1~1users~1{userId}~1drafts~1{id}/put/requestBody", "Draft"),
  ],
} satisfies OpenapiToolNamesOptions;
