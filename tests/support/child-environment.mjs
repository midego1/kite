/**
 * This process's environment for a child that must run without coverage collection, such as one with a small heap:
 * the limit would also have to hold the instrumentation, and counting every block makes byte loops several times
 * slower. Leaving `NODE_V8_COVERAGE` out is not enough: Node copies its own value into the environment of every child
 * that does not name the variable, so it has to be there as `undefined`. Only for a child whose coverage the gate
 * (`scripts/quality/coverage-config.json`) does not need.
 */
export function environmentWithoutCoverage() {
	const { NODE_TEST_CONTEXT: _testContext, ...environment } = process.env;
	return { ...environment, NODE_V8_COVERAGE: undefined };
}
