import type { z } from 'zod';

type EnvSource = Readonly<Record<string, string | undefined>>;

/**
 * Thrown when a service's environment is invalid. The message names each
 * offending variable and the reason, but never includes any variable's value,
 * so it is safe to log.
 */
export class EnvValidationError extends Error {
  override readonly name = 'EnvValidationError';

  constructor(
    readonly service: string,
    readonly problems: readonly string[],
  ) {
    super(
      [
        `Invalid environment configuration for ${service}:`,
        ...problems.map((problem) => `  - ${problem}`),
        'Set these variables in the process environment or in the repository-root .env file (see .env.example).',
      ].join('\n'),
    );
  }
}

/**
 * Validates environment variables against a service schema.
 * Empty strings are treated as unset so that `KEY=` lines in .env behave like
 * missing variables rather than silently passing as "".
 */
export function parseEnv<Schema extends z.ZodType>(
  service: string,
  schema: Schema,
  source: EnvSource = process.env,
): z.output<Schema> {
  const input: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && value.trim() !== '') input[key] = value;
  }

  const result = schema.safeParse(input);
  if (result.success) return result.data;

  const problems = result.error.issues.map((issue) => {
    const key = issue.path.map(String).join('.') || '(root)';
    const missing = issue.path.length > 0 && input[String(issue.path[0])] === undefined;
    return missing && issue.code !== 'custom'
      ? `${key}: is required but not set`
      : `${key}: ${issue.message}`;
  });
  throw new EnvValidationError(service, problems);
}
