// Runs one speech model in its own process: decoding blocks for seconds, and
// ending the process is the only way to get the model's memory back.
import { createRequire } from "node:module";

const { OfflineRecognizer } = createRequire(import.meta.url)("sherpa-onnx-node");
let recognizer = null;

process.on("message", (message) => {
  try {
    if (message.type === "load") {
      recognizer = new OfflineRecognizer(message.config);
      process.send({ type: "ready" });
      return;
    }
    const texts = message.pieces.map((samples) => {
      const stream = recognizer.createStream();
      stream.acceptWaveform({ sampleRate: message.sampleRate, samples });
      recognizer.decode(stream);
      return recognizer.getResult(stream).text;
    });
    process.send({ type: "result", id: message.id, texts });
  } catch (error) {
    process.send({ type: "error", id: message.id, message: error instanceof Error ? error.message : String(error) });
  }
});
process.on("disconnect", () => process.exit(0));
