// Song ids as hooks/src/fetch.ts makes them: sha256 of "<category>_<title>".
import { createHash } from "node:crypto"

export const songId = (title: string, category = 1) =>
  createHash("sha256").update(`${category}_${title}`).digest("hex")
