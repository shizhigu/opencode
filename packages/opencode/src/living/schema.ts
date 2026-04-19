import { ulid } from "ulid"
import z from "zod"

function brandedID<Brand extends string>(prefix: string, brand: Brand) {
  const schema = z.string().startsWith(`${prefix}_`).brand<Brand>()
  type T = z.infer<typeof schema>
  const make = (raw?: string): T => schema.parse(raw ?? `${prefix}_${ulid()}`)
  const ascending = (): T => make()
  return Object.assign(schema, { make, ascending })
}

export const TaskID = brandedID("ltsk", "@opencode/Living/TaskID")
export type TaskID = z.infer<typeof TaskID>

export const BranchID = brandedID("lbr", "@opencode/Living/BranchID")
export type BranchID = z.infer<typeof BranchID>

export const SuggestionID = brandedID("lsug", "@opencode/Living/SuggestionID")
export type SuggestionID = z.infer<typeof SuggestionID>

export const RuleName = z.string().min(1).brand<"@opencode/Living/RuleName">()
export type RuleName = z.infer<typeof RuleName>
export const ruleName = (raw: string): RuleName => RuleName.parse(raw)
