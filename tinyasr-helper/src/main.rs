//! tinyasr-helper: stdin (f32 little-endian mono 16 kHz PCM) -> stdout JSON transcript.
//!
//! Usage:
//!   tinyasr-helper transcribe --asr <file.tzf> --vad <silero_vad.onnx> [--para <tinypar.tpar>]
//!                             --lang <code> [--beam 4] [--threads 2]
//!   tinyasr-helper langs --asr <file.tzf> --vad <silero_vad.onnx>
//!   tinyasr-helper version
//!
//! The process is a one-shot helper spawned by the DSH TinyASR voice provider; it never touches
//! the network and never writes files.

use std::io::{Read, Write};
use std::time::Instant;

use tinyasr::{Models, Transcription};

fn usage() -> &'static str {
    "usage: tinyasr-helper transcribe --asr <tzf> --vad <onnx> [--para <tpar>] --lang <code> [--beam N] [--threads N] | langs --asr <tzf> --vad <onnx> | version"
}

struct Options {
    asr: String,
    vad: String,
    para: Option<String>,
    lang: String,
    beam: usize,
    threads: usize,
}

fn parse(args: &[String]) -> Result<Options, String> {
    let mut asr = None;
    let mut vad = None;
    let mut para = None;
    let mut lang = String::new();
    let mut beam = 4usize;
    let mut threads = 2usize;
    let mut i = 0;
    while i < args.len() {
        let key = args[i].as_str();
        let mut value = || -> Result<String, String> {
            i += 1;
            args.get(i).cloned().ok_or_else(|| format!("missing value for {key}"))
        };
        match key {
            "--asr" => asr = Some(value()?),
            "--vad" => vad = Some(value()?),
            "--para" => para = Some(value()?),
            "--lang" => lang = value()?,
            "--beam" => beam = value()?.parse().map_err(|_| "--beam must be a number")?,
            "--threads" => threads = value()?.parse().map_err(|_| "--threads must be a number")?,
            other => return Err(format!("unknown argument: {other}")),
        }
        i += 1;
    }
    Ok(Options {
        asr: asr.ok_or("--asr is required")?,
        vad: vad.ok_or("--vad is required")?,
        para,
        lang,
        beam: beam.max(1),
        threads: threads.max(1),
    })
}

fn load(opts: &Options) -> Result<Models, String> {
    let mut models = Models::load_file(&opts.asr, &opts.vad).map_err(|e| format!("model load failed: {e}"))?;
    if let Some(para) = &opts.para {
        models
            .set_para_file(Some(std::path::Path::new(para)))
            .map_err(|e| format!("paragraph model load failed: {e}"))?;
    }
    models.set_threads(opts.threads);
    Ok(models)
}

/// Escape a string for a JSON string literal.
fn json_string(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn transcribe(opts: &Options) -> Result<(), String> {
    if opts.lang.trim().is_empty() {
        return Err("--lang is required".into());
    }
    let models = load(opts)?;

    let mut raw = Vec::new();
    std::io::stdin()
        .read_to_end(&mut raw)
        .map_err(|e| format!("cannot read audio from stdin: {e}"))?;
    if raw.len() % 4 != 0 {
        return Err("audio input length must be a multiple of 4 bytes (f32 samples)".into());
    }
    let mut samples = Vec::with_capacity(raw.len() / 4);
    for chunk in raw.chunks_exact(4) {
        let sample = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        if !sample.is_finite() {
            return Err("audio contains a non-finite sample".into());
        }
        samples.push(sample.clamp(-1.0, 1.0));
    }

    let audio_seconds = samples.len() as f64 / tinyasr::SAMPLE_RATE as f64;

    let mut transcription = Transcription::new(&models, &opts.lang, opts.beam).map_err(|e| format!("language error: {e}"))?;

    let started = Instant::now();
    let mut text = String::new();
    let mut append = |words: Vec<tinyasr::Word>| {
        for word in words {
            if text.is_empty() || word.join {
                text.push_str(&word.text);
            } else {
                text.push(' ');
                text.push_str(&word.text);
            }
        }
    };
    for chunk in samples.chunks(8000) {
        transcription.push(chunk);
        while let Some(piece) = transcription.next() {
            append(piece);
        }
    }
    transcription.finish();
    while let Some(piece) = transcription.next() {
        append(piece);
    }
    let inference_seconds = started.elapsed().as_secs_f64();

    let mut json = String::new();
    json.push_str("{\"text\":");
    json_string(&text, &mut json);
    json.push_str(&format!(
        ",\"audioSeconds\":{audio_seconds:.6},\"inferenceSeconds\":{inference_seconds:.6}}}"
    ));
    let mut stdout = std::io::stdout().lock();
    writeln!(stdout, "{json}").map_err(|e| format!("cannot write stdout: {e}"))?;
    stdout.flush().map_err(|e| format!("cannot flush stdout: {e}"))?;
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(command) = args.first() else {
        eprintln!("{}", usage());
        std::process::exit(2);
    };
    let rest = &args[1..];
    let result = match command.as_str() {
        "version" => {
            println!(
                "{{\"helper\":\"{}\",\"tinyasrApi\":{}}}",
                env!("CARGO_PKG_VERSION"),
                tinyasr::version()
            );
            Ok(())
        }
        "langs" => {
            let parsed = match parse(rest) {
                Ok(o) => o,
                Err(e) => {
                    eprintln!("{e}");
                    std::process::exit(2);
                }
            };
            match load(&parsed) {
                Ok(models) => {
                    let langs = models.langs();
                    let mut json = String::from("[");
                    for (i, lang) in langs.iter().enumerate() {
                        if i > 0 {
                            json.push(',');
                        }
                        json_string(lang, &mut json);
                    }
                    json.push(']');
                    println!("{json}");
                    Ok(())
                }
                Err(e) => Err(e),
            }
        }
        "transcribe" => match parse(rest) {
            Ok(opts) => transcribe(&opts),
            Err(e) => Err(e),
        },
        other => Err(format!("unknown command: {other}\n{}", usage())),
    };
    if let Err(e) = result {
        eprintln!("{e}");
        std::process::exit(1);
    }
}
