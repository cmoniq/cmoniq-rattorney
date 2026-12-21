/**
 * The placeholders of the source of a pipeline status (SRQ-RAT-166).
 *
 * The command and the URL of the repository configuration name the commit, the context and
 * the repository of the landing; the values come from the landing itself, so that no
 * repository, no commit and no context is written in the code.
 */

/** Fill the placeholders of a template with the values of the landing. */
export function fillPlaceholders(
  template: string,
  values: Readonly<Record<string, string>>,
): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = values[name]
    return value === undefined ? match : value
  })
}

/** The repository of the landing, split into its owner and its name. */
export function splitRepository(repository: string): { owner: string; name: string } {
  const at = repository.lastIndexOf("/")
  if (at < 0) return { owner: "", name: repository }
  return { owner: repository.slice(0, at), name: repository.slice(at + 1) }
}
