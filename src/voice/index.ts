import type { Config } from "../config/index.js";
import type { Media } from "../telegram/types.js";
export class Voice {
  constructor(readonly config: Config["voice"]) {}
  async transcribe(
    bytes: Uint8Array,
    media: Media,
    isVoice: boolean,
  ): Promise<string> {
    if (!this.config.enabled) throw Error("Voice transcription is disabled");
    if (bytes.length > 25000000)
      throw Error(
        "Audio exceeds the transcription endpoint limit (25,000,000 bytes)",
      );
    const data = new FormData();
    data.append(
      "file",
      new Blob([Buffer.from(bytes)], {
        type: isVoice
          ? "audio/ogg"
          : (media.mime_type ?? "application/octet-stream"),
      }),
      isVoice ? "voice.ogg" : (media.file_name ?? "audio.mp3"),
    );
    data.append("model", this.config.model);
    if (this.config.language) data.append("language", this.config.language);
    let response: Response;
    try {
      response = await fetch(`${this.config.base_url}/audio/transcriptions`, {
        method: "POST",
        headers: this.config.api_key
          ? { authorization: `Bearer ${this.config.api_key}` }
          : {},
        body: data,
        signal: AbortSignal.timeout(120000),
      });
    } catch {
      throw Error("Voice transcription connection failed");
    }
    if (!response.ok)
      throw Error(`Voice transcription failed (HTTP ${response.status})`);
    const result = (await response.json()) as { text?: unknown };
    if (typeof result.text !== "string" || !result.text.trim())
      throw Error("Voice transcription returned no text");
    return result.text;
  }
  async doctor(): Promise<void> {
    // One second of mono 16 kHz PCM silence, a standard WAV container.
    const wav = Buffer.alloc(44 + 32000);
    wav.write("RIFF", 0);
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(16000, 24);
    wav.writeUInt32LE(32000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(32000, 40);
    try {
      await this.transcribe(
        wav,
        { file_id: "doctor", file_name: "silence.wav", mime_type: "audio/wav" },
        false,
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "Voice transcription returned no text"
      )
        return;
      throw error;
    }
  }
}
