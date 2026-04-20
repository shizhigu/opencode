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

export const TaskID = brandedID("gtsk", "@opencode/MultiAgent/TaskID")
export type TaskID = z.infer<typeof TaskID>

export const AttemptID = brandedID("gatt", "@opencode/MultiAgent/AttemptID")
export type AttemptID = z.infer<typeof AttemptID>
