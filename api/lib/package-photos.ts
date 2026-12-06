import { z } from "zod";
import { TRPCError } from "@trpc/server";
export const packagePhotosInput = z
  .array(z.string().max(2 * 1024 * 1024))
  .max(5)
  .default([]);
export function validatePackagePhotos(photos: string[]) {
  for (const photo of photos) {
    const match =
      /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(photo);
    if (!match)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Choose JPG, PNG or WEBP package photos.",
      });
    const bytes = Buffer.from(match[2], "base64");
    const valid =
      match[1] === "jpeg"
        ? bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))
        : match[1] === "png"
          ? bytes
              .subarray(0, 8)
              .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
          : bytes.subarray(0, 4).toString() === "RIFF" &&
            bytes.subarray(8, 12).toString() === "WEBP";
    if (!valid || bytes.length < 12 || bytes.toString("base64") !== match[2])
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This package photo is not a valid image.",
      });
  }
}
