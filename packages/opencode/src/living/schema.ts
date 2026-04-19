import { ulid } from "ulid"
import { Schema } from "effect"

const factory = (prefix: string) => {
  const Brand = Schema.String.pipe(Schema.brand(`@opencode/Living/${prefix}`))
  const make = (raw?: string) => Brand.make(raw ?? `${prefix}_${ulid()}`)
  const ascending = () => make()
  return Object.assign(Brand, { make, ascending })
}

export const TaskID = factory("ltsk")
export type TaskID = Schema.Schema.Type<typeof TaskID>

export const BranchID = factory("lbr")
export type BranchID = Schema.Schema.Type<typeof BranchID>

export const SuggestionID = factory("lsug")
export type SuggestionID = Schema.Schema.Type<typeof SuggestionID>

export const RuleName = Schema.String.pipe(Schema.brand("@opencode/Living/RuleName"))
export type RuleName = Schema.Schema.Type<typeof RuleName>
