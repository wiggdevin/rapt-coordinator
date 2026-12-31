/**
 * Imported first by the executable. From here on only the report is written:
 * Node's warnings, a library's log lines and anything else sent to these streams
 * can carry what a caller or a provider chose.
 */
export const stdout = process.stdout.write.bind(process.stdout);
export const stderr = process.stderr.write.bind(process.stderr);

const nothing = () => true;
process.stdout.write = nothing;
process.stderr.write = nothing;
process.removeAllListeners("warning");
process.on("warning", () => {});
