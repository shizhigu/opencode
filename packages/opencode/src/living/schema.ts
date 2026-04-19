import { ulid } from "ulid"
import z from "zod"

function brandedID<Brand extends string>(prefix: string, brand: Brand) {
  const schema = z.string().startsWith(`${prefix}_`).brand<Brand>()
  type T = z.infer<typeof schema>
  const make = (raw?: string): T => {
    const value = raw ?? `${prefix}_${ulid()}`
    return value as T
  }
  const ascending = (): T => make()
  return Object.assign(schema, { make, ascending, brand })
}

export const TaskID = brandedID("ltsk", "@opencode/Living/TaskID")
export type TaskID = z.infer<typeof TaskID>

export const BranchID = brandedID("lbr", "@opencode/Living/BranchID")
export type BranchID = z.infer<typeof BranchID>

export const SuggestionID = brandedID("lsug", "@opencode/Living/SuggestionID")
export type SuggestionID = z.infer<typeof SuggestionID>

const RuleNameSchema = z.string().min(1).brand<"@opencode/Living/RuleName">()
export type RuleName = z.infer<typeof RuleNameSchema>
export const RuleName = Object.assign(RuleNameSchema, {
  make: (raw: string): RuleName => raw as RuleName,
})
export const ruleName = (raw: string): RuleName => raw as RuleName
