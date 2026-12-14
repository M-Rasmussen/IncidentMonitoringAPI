const { z } = require("zod");

// Keeps the Zod 3 type-error wording that API clients already receive.
function typeError({ expected, input }) {
  if (input === undefined) return "Required";

  const received =
    input === null ? "null" : Array.isArray(input) ? "array" : typeof input;

  return `Expected ${expected}, received ${received}`;
}

// refine, not min(1): Zod 4 also runs min() on [], adding a second error.
function requiredString(message) {
  return z.string({ error: typeError }).refine(value => value.length > 0, message);
}

const createEventSchema = z.object({
  service: requiredString("Service is required"),
  level: z.enum(["info", "warn", "error", "critical"], {
    error: "Level must be one of: info, warn, error, critical"
  }),
  message: requiredString("Message is required"),
  metadata: z.object({}, { error: typeError }).passthrough().optional()
}, { error: typeError });

module.exports = {
  createEventSchema
};