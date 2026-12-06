import { z } from "zod";
export const tplCompanyInput = z.object({
  name: z.string().trim().min(2).max(100),
  code: z
    .string()
    .trim()
    .toUpperCase()
    .min(2)
    .max(10)
    .regex(
      /^[A-Z0-9_-]+$/,
      "Use letters, numbers, hyphens or underscores for the company code."
    ),
  phone: z
    .string()
    .trim()
    .min(7)
    .max(20)
    .regex(/^[+\d ()-]+$/, "Enter a valid contact phone number.")
    .optional(),
  email: z.string().trim().email().max(100).optional(),
  address: z.string().trim().max(1000).optional(),
  contactPerson: z.string().trim().max(100).optional(),
  pickupOptions: z
    .enum(["both", "pickup_only", "dropoff_only"])
    .default("both"),
});
