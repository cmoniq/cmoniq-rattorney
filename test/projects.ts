import type { RequirementProjects } from "../src/index.js"

/**
 * The project prefixes a test workspace registers.
 *
 * A requirement id names its project by its middle part, so a test that cites an id needs
 * the registry that maps that prefix to the project of the id.
 */
export const TEST_PROJECTS: RequirementProjects = new Map([
  ["RAT", "rattorney"],
  ["HRN", "simon_ide"],
  ["BRD", "board"],
])
