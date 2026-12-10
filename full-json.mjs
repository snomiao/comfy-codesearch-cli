// Finish rendering an already-fetched response using JavaScript's exact JSON
// number, UTF-16 and object enumeration semantics.
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
try {
  const data = JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
  process.stdout.write(
    JSON.stringify(data?.data?.search?.results?.results ?? []),
  );
} catch (error) {
  console.error("Error:", error?.message || error);
  process.exitCode = 1;
}
