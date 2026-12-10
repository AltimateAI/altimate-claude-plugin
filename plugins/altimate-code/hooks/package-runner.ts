// A dbt package repo (Tuva, dbt_utils) is run from the project below it that installs it by a local path
// (`integration_tests`): its packages are installed there, and dbt writes the manifest there. The dbt helpers run
// dbt in that project; the lineage half reads the manifest it writes when the package has none of its own.

/** `a/./b/../c` → `a/c`: two spellings of one folder are one project, one queue, one identity. */
export function normalize(path: string): string {
  const out: string[] = []
  for (const part of path.replace(/\\/g, '/').split('/')) {
    if (part === '.' || (part === '' && out.length > 0)) continue
    if (part === '..' && out.length > 1 && out[out.length - 1] !== '..') out.pop()
    else out.push(part)
  }
  return out.join('/') || '/'
}
