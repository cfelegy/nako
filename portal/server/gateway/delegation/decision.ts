import { z } from "zod";

export const RequestDecision = z.enum(["accept", "decline", "reply"]);
export const OwnerAnswer = z.strictObject({
  decision: RequestDecision, text: z.string(), private_reply: z.literal(true).optional(), instruction: z.literal(true).optional(),
});
