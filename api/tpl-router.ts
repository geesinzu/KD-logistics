import { TRPCError } from "@trpc/server";
import { tplCompanyInput } from "@contracts/tpl-company";
import { z } from "zod";
import { eq, desc } from "drizzle-orm";
import { thirdPartyLogistics, tplUsers, activityLog } from "@db/schema";
import { getDb } from "./queries/connection";
import { createRouter, publicQuery, tplQuery, adminQuery } from "./middleware";
import bcrypt from "bcryptjs";
import { createTplToken } from "./lib/auth";

const PHONE_REGEX = /^\d{11}$/;

export const tplRouter = createRouter({
  list: publicQuery.query(async () => {
    const db = getDb();
    return db.select().from(thirdPartyLogistics).where(eq(thirdPartyLogistics.status, "active")).orderBy(desc(thirdPartyLogistics.createdAt));
  }),

  create: adminQuery
    .input(tplCompanyInput)
    .mutation(async ({ input, ctx }) => {
      try {
        return await getDb().transaction(async tx => {
          const result = await tx.insert(thirdPartyLogistics).values(input);
          const id = Number(result[0].insertId);
          await tx.insert(activityLog).values({ userId: ctx.user.id, action: "create_tpl_company", entityType: "tpl_company", entityId: id, details: { name: input.name, code: input.code } });
          return { success: true, id, name: input.name, contactPerson: input.contactPerson ?? "", phone: input.phone ?? "" };
        });
      } catch (error) {
        const e = error as { code?: string; cause?: { code?: string } };
        if (e.code === "ER_DUP_ENTRY" || e.cause?.code === "ER_DUP_ENTRY")
          throw new TRPCError({ code: "CONFLICT", message: "That company code is already in use. Choose a different code or select the existing company." });
        throw error;
      }
    }),

  // TPL user login
  login: publicQuery
    .input(z.object({
      phone: z.string(),
      password: z.string(),
    }))
    .mutation(async ({ input }) => {
      const db = getDb();
      const results = await db.select().from(tplUsers).where(eq(tplUsers.phone, input.phone)).limit(1);
      const user = results[0];
      if (!user) throw new Error("Invalid credentials");
      const valid = await bcrypt.compare(input.password, user.passwordHash);
      if (!valid) throw new Error("Invalid credentials");
      if (user.status !== "active") throw new Error("This 3PL account is inactive. Contact KEDI administration.");
      const token = await createTplToken(user.id);
      return { token, user: { id: user.id, name: user.name, role: user.role, tplId: user.tplId } };
    }),

  // Admin: Create TPL user account (for 3PL portal login)
  createUser: adminQuery
    .input(z.object({
      name: z.string().min(2),
      phone: z.string().regex(PHONE_REGEX, "Enter an 11-digit phone number"),
      password: z.string().min(4),
      tplId: z.number(),
      role: z.string().default("tpl_staff"),
    }))
    .mutation(async ({ input }) => {
      const db = getDb();
      const passwordHash = await bcrypt.hash(input.password, 10);
      await db.insert(tplUsers).values({
        name: input.name,
        phone: input.phone,
        passwordHash,
        tplId: input.tplId,
        role: input.role as any,
        status: "active",
      });
      return { success: true };
    }),

  // Admin: List all TPL users
  deleteUser: adminQuery
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input }) => {
      const db = getDb();
      await db.delete(tplUsers).where(eq(tplUsers.id, input.id));
      return { success: true };
    }),

  listUsers: adminQuery.query(async () => {
    const db = getDb();
    const users = await db.select().from(tplUsers).orderBy(desc(tplUsers.createdAt));
    const tpls = await db.select().from(thirdPartyLogistics);
    return users.map(u => ({
      ...u,
      tplName: tpls.find(t => t.id === u.tplId)?.name || "Unknown",
      passwordHash: undefined,
    }));
  }),

  // TPL me - current user info
  me: tplQuery.query(async ({ ctx }) => {
    const db = getDb();
    const user = await db.select().from(tplUsers).where(eq(tplUsers.id, ctx.tplUser!.id)).limit(1);
    const tpl = user[0]?.tplId
      ? await db.select().from(thirdPartyLogistics).where(eq(thirdPartyLogistics.id, user[0].tplId)).limit(1)
      : [];
    return {
      id: user[0]?.id,
      name: user[0]?.name,
      phone: user[0]?.phone,
      tplId: user[0]?.tplId,
      tplName: tpl[0]?.name || null,
      role: user[0]?.role,
    };
  }),
});
