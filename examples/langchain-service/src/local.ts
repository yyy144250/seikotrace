// Keep this standalone demo local even if the shell enables LangSmith.
for (const key of [
  "LANGCHAIN_TRACING", "LANGCHAIN_TRACING_V2", "LANGSMITH_TRACING",
  "LANGSMITH_TRACING_V2", "LANGCHAIN_VERBOSE",
]) {
  delete process.env[key];
}
