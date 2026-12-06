import { z } from "zod";
export const externalTransportInput = z.object({
  contactName: z.string().trim().min(2).max(100),
  contactPhone: z.string().trim().min(7).max(30),
  waybill: z.string().trim().max(100).default(""),
});
export const externalTransportConfig = externalTransportInput.extend({
  tplId: z.number().int().positive(),
});
export type ExternalTransportInput = z.infer<typeof externalTransportInput>;
export const externalUpdateInput = z.object({
  shipmentId: z.number().int().positive(),
  expectedStatus: z.string().max(50),
  action: z.enum(["handover", "departed", "progress", "delay"]),
  source: z.enum(["phone", "whatsapp", "waybill", "in_person"]),
  reportedBy: z.string().trim().min(2).max(100),
  occurredAt: z.string().datetime(),
  location: z.string().trim().min(2).max(200),
  note: z.string().trim().min(3).max(1500),
  receivedQty: z.number().int().positive().optional(),
  condition: z.enum(["good", "partial", "damaged"]).default("good"),
});
