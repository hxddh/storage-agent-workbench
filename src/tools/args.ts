import { z } from 'zod'

/**
 * The arguments of a tool. Models fill optional fields with null, which means "not given". A name that
 * does not exist is an error that lists the right ones: dropped silently, `profile: "prod"` would read
 * the default connection.
 */
export function toolArgs<S extends z.ZodRawShape>(shape: S): z.ZodObject<S> {
  const fields = Object.entries(shape).map(([name, field]) => {
    const type = field as z.ZodType
    const optional = type.safeParse(undefined).success
    // A field that has its own meaning for null keeps it.
    if (!optional || type.safeParse(null).success) return [name, type]
    return [name, z.preprocess((v) => v ?? undefined, type).optional()]
  })
  return z.strictObject(Object.fromEntries(fields), {
    error: (issue) =>
      issue.code === 'unrecognized_keys'
        ? `Unknown argument ${(issue.keys as string[]).map((k) => `"${k}"`).join(', ')}. The arguments are: ${Object.keys(shape).join(', ')}.`
        : undefined,
  }) as unknown as z.ZodObject<S>
}
