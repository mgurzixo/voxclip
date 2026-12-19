/*
 * voxclip engine #1 — NVIDIA Parakeet TDT 0.6B v3 (int8) via sherpa-onnx.
 *
 * Speaks the voxclip JSONL engine contract v1 over stdio (doc/spec-voxclip.md §4):
 *
 *   -> {"event":"ready","contract":1,"engine":"parakeet-tdt-0.6b-v3-int8", ...}
 *   <- {"id":12,"type":"transcribe","wav":"/abs/chunk.wav","language":"fr"}
 *   -> {"id":12,"text":"Bonjour.","rtf":0.42}
 *   -> {"id":12,"error":"<reason>"}          // never silent
 *
 * Audio contract: 16 kHz, mono, s16 WAV file by absolute path.
 * Fail loudly: any fatal condition exits non-zero with a message on stderr.
 *
 * GPL-3.0-or-later.
 */

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "c-api.h"

#define CONTRACT_VERSION 1
#define ENGINE_NAME "parakeet-tdt-0.6b-v3-int8"
#define SAMPLE_RATE 16000
#define FEATURE_DIM 128
#define DEFAULT_THREADS 4

static double now_sec(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec + (double)ts.tv_nsec / 1e9;
}

/* ---------- minimal JSON helpers for the fixed message shapes ---------- */

/* Locate "key" in line; return pointer just after the key's ':' or NULL. */
static const char *find_key(const char *line, const char *key) {
  const char *p = strstr(line, key);
  if (!p) return NULL;
  p = strchr(p + strlen(key), ':');
  return p ? p + 1 : NULL;
}

static long parse_id(const char *line, int *ok) {
  *ok = 0;
  const char *p = find_key(line, "\"id\"");
  if (!p) return -1;
  while (*p == ' ' || *p == '\t') p++;
  char *end = NULL;
  long v = strtol(p, &end, 10);
  if (end == p) return -1;
  *ok = 1;
  return v;
}

/* Parse a JSON string value after key. Returns malloc'd unescaped string or NULL. */
static char *parse_string(const char *line, const char *key) {
  const char *p = find_key(line, key);
  if (!p) return NULL;
  while (*p == ' ' || *p == '\t') p++;
  if (*p != '"') return NULL;
  p++;
  size_t cap = 64, len = 0;
  char *out = malloc(cap);
  if (!out) return NULL;
  while (*p && *p != '"') {
    unsigned char c = (unsigned char)*p;
    unsigned char buf[4];
    size_t n = 0;
    if (c == '\\') {
      p++;
      switch (*p) {
        case '"': buf[0] = '"'; n = 1; break;
        case '\\': buf[0] = '\\'; n = 1; break;
        case '/': buf[0] = '/'; n = 1; break;
        case 'b': buf[0] = '\b'; n = 1; break;
        case 'f': buf[0] = '\f'; n = 1; break;
        case 'n': buf[0] = '\n'; n = 1; break;
        case 'r': buf[0] = '\r'; n = 1; break;
        case 't': buf[0] = '\t'; n = 1; break;
        case 'u': {
          unsigned cp = 0;
          for (int i = 1; i <= 4; i++) {
            char h = p[i];
            unsigned d;
            if (h >= '0' && h <= '9') d = (unsigned)(h - '0');
            else if (h >= 'a' && h <= 'f') d = (unsigned)(h - 'a' + 10);
            else if (h >= 'A' && h <= 'F') d = (unsigned)(h - 'A' + 10);
            else { free(out); return NULL; }
            cp = cp * 16 + d;
          }
          p += 4;
          if (cp >= 0xD800 && cp <= 0xDBFF && p[1] == '\\' && p[2] == 'u') {
            /* surrogate pair */
            unsigned lo = 0;
            for (int i = 3; i <= 6; i++) {
              char h = p[i];
              unsigned d;
              if (h >= '0' && h <= '9') d = (unsigned)(h - '0');
              else if (h >= 'a' && h <= 'f') d = (unsigned)(h - 'a' + 10);
              else if (h >= 'A' && h <= 'F') d = (unsigned)(h - 'A' + 10);
              else { free(out); return NULL; }
              lo = lo * 16 + d;
            }
            if (lo < 0xDC00 || lo > 0xDFFF) { free(out); return NULL; }
            cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
            p += 6;
          }
          if (cp < 0x80) { buf[0] = (unsigned char)cp; n = 1; }
          else if (cp < 0x800) {
            buf[0] = (unsigned char)(0xC0 | (cp >> 6));
            buf[1] = (unsigned char)(0x80 | (cp & 0x3F));
            n = 2;
          } else if (cp < 0x10000) {
            buf[0] = (unsigned char)(0xE0 | (cp >> 12));
            buf[1] = (unsigned char)(0x80 | ((cp >> 6) & 0x3F));
            buf[2] = (unsigned char)(0x80 | (cp & 0x3F));
            n = 3;
          } else {
            buf[0] = (unsigned char)(0xF0 | (cp >> 18));
            buf[1] = (unsigned char)(0x80 | ((cp >> 12) & 0x3F));
            buf[2] = (unsigned char)(0x80 | ((cp >> 6) & 0x3F));
            buf[3] = (unsigned char)(0x80 | (cp & 0x3F));
            n = 4;
          }
          break;
        }
        default: free(out); return NULL;
      }
      if (n) {
        if (len + n + 1 > cap) {
          cap = (len + n + 1) * 2;
          char *nv = realloc(out, cap);
          if (!nv) { free(out); return NULL; }
          out = nv;
        }
        memcpy(out + len, buf, n);
        len += n;
      }
      p++;
    } else {
      if (len + 2 > cap) {
        cap = (len + 2) * 2;
        char *nv = realloc(out, cap);
        if (!nv) { free(out); return NULL; }
        out = nv;
      }
      out[len++] = (char)c;
      p++;
    }
  }
  if (*p != '"') { free(out); return NULL; }
  out[len] = '\0';
  return out;
}

/* Print s as a JSON string (UTF-8 passthrough, control chars escaped). */
static void print_json_string(FILE *f, const char *s) {
  fputc('"', f);
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    unsigned char c = *p;
    switch (c) {
      case '"': fputs("\\\"", f); break;
      case '\\': fputs("\\\\", f); break;
      case '\n': fputs("\\n", f); break;
      case '\r': fputs("\\r", f); break;
      case '\t': fputs("\\t", f); break;
      default:
        if (c < 0x20) fprintf(f, "\\u%04x", c);
        else fputc(c, f);
    }
  }
  fputc('"', f);
}

/* ---------- WAV reading (contract: 16 kHz mono s16) ---------- */

static char *read_wav(const char *path, float **out_samples, int32_t *out_n) {
  *out_samples = NULL;
  *out_n = 0;
  FILE *f = fopen(path, "rb");
  if (!f) return strdup("cannot open wav file");
  if (fseek(f, 0, SEEK_END) != 0) { fclose(f); return strdup("cannot seek wav"); }
  long size = ftell(f);
  if (size < 12) { fclose(f); return strdup("wav too small"); }
  rewind(f);
  unsigned char *data = malloc((size_t)size);
  if (!data) { fclose(f); return strdup("out of memory reading wav"); }
  if (fread(data, 1, (size_t)size, f) != (size_t)size) {
    free(data); fclose(f); return strdup("cannot read wav");
  }
  fclose(f);
  if (memcmp(data, "RIFF", 4) != 0 || memcmp(data + 8, "WAVE", 4) != 0) {
    free(data); return strdup("not a RIFF/WAVE file");
  }
  uint32_t off = 12;
  int have_fmt = 0, have_data = 0;
  while (off + 8 <= (uint32_t)size) {
    uint32_t clen = (uint32_t)data[off + 4] | ((uint32_t)data[off + 5] << 8) |
                    ((uint32_t)data[off + 6] << 16) | ((uint32_t)data[off + 7] << 24);
    if (off + 8 + clen > (uint32_t)size) { free(data); return strdup("truncated wav chunk"); }
    if (memcmp(data + off, "fmt ", 4) == 0 && clen >= 16) {
      uint16_t fmt = (uint16_t)(data[off + 8] | (data[off + 9] << 8));
      uint16_t ch = (uint16_t)(data[off + 10] | (data[off + 11] << 8));
      uint32_t sr = (uint32_t)data[off + 12] | ((uint32_t)data[off + 13] << 8) |
                    ((uint32_t)data[off + 14] << 16) | ((uint32_t)data[off + 15] << 24);
      if (fmt != 1) { free(data); return strdup("wav: only PCM s16 is supported"); }
      if (ch != 1) { free(data); return strdup("wav: must be mono (contract §4)"); }
      if (sr != SAMPLE_RATE) { free(data); return strdup("wav: must be 16 kHz (contract §4)"); }
      have_fmt = 1;
    } else if (memcmp(data + off, "data", 4) == 0) {
      if (!have_fmt) { free(data); return strdup("wav: data chunk before fmt"); }
      uint32_t n = clen / 2;
      float *samples = malloc((size_t)n * sizeof(float));
      if (!samples) { free(data); return strdup("out of memory for samples"); }
      for (uint32_t i = 0; i < n; i++) {
        int16_t v = (int16_t)((uint16_t)data[off + 8 + 2 * i] |
                              ((uint16_t)data[off + 8 + 2 * i + 1] << 8));
        samples[i] = (float)v / 32768.0f;
      }
      *out_samples = samples;
      *out_n = (int32_t)n;
      have_data = 1;
    }
    off += 8 + clen + (clen & 1);
  }
  free(data);
  if (!have_data) return strdup("wav: no data chunk");
  return NULL; /* OK */
}

/* ---------- main ---------- */

int main(int argc, char **argv) {
  const char *model_dir = NULL;
  int threads = DEFAULT_THREADS;
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--model-dir") == 0 && i + 1 < argc) {
      model_dir = argv[++i];
    } else if (strcmp(argv[i], "--threads") == 0 && i + 1 < argc) {
      threads = atoi(argv[++i]);
      if (threads < 1) threads = 1;
    } else {
      fprintf(stderr, "voxclip-engine-parakeet: unknown argument '%s'\n"
              "usage: voxclip-engine-parakeet --model-dir <dir> [--threads N]\n", argv[i]);
      return 2;
    }
  }
  if (!model_dir) {
    fprintf(stderr, "voxclip-engine-parakeet: --model-dir is required\n");
    return 2;
  }

  char enc[4096], dec[4096], join[4096], tok[4096];
  snprintf(enc, sizeof enc, "%s/encoder.int8.onnx", model_dir);
  snprintf(dec, sizeof dec, "%s/decoder.int8.onnx", model_dir);
  snprintf(join, sizeof join, "%s/joiner.int8.onnx", model_dir);
  snprintf(tok, sizeof tok, "%s/tokens.txt", model_dir);

  SherpaOnnxOfflineRecognizerConfig config;
  memset(&config, 0, sizeof config);
  config.feat_config.sample_rate = SAMPLE_RATE;
  config.feat_config.feature_dim = FEATURE_DIM;
  config.model_config.transducer.encoder = enc;
  config.model_config.transducer.decoder = dec;
  config.model_config.transducer.joiner = join;
  config.model_config.tokens = tok;
  config.model_config.num_threads = threads;
  config.model_config.debug = 0;
  config.model_config.provider = "cpu";
  config.model_config.model_type = "nemo_transducer";
  config.decoding_method = "greedy_search";

  double t0 = now_sec();
  const SherpaOnnxOfflineRecognizer *rec = SherpaOnnxCreateOfflineRecognizer(&config);
  if (!rec) {
    fprintf(stderr, "voxclip-engine-parakeet: SherpaOnnxCreateOfflineRecognizer failed "
                    "(model dir: %s)\n", model_dir);
    return 1;
  }
  double load_s = now_sec() - t0;

  fputs("{\"event\":\"ready\",\"contract\":", stdout);
  printf("%d", CONTRACT_VERSION);
  fputs(",\"engine\":" , stdout);
  print_json_string(stdout, ENGINE_NAME);
  fputs(",\"languages\":[\"bg\",\"hr\",\"cs\",\"da\",\"nl\",\"en\",\"et\",\"fi\",\"fr\",\"de\","
        "\"el\",\"hu\",\"it\",\"lv\",\"lt\",\"mt\",\"pl\",\"pt\",\"ro\",\"ru\",\"sk\",\"sl\","
        "\"es\",\"sv\",\"uk\"],\"modes\":[\"batch\"],\"model_load_s\":", stdout);
  printf("%.2f}\n", load_s);
  fflush(stdout);

  char *line = NULL;
  size_t linecap = 0;
  ssize_t n;
  while ((n = getline(&line, &linecap, stdin)) != -1) {
    if (n > 0 && line[n - 1] == '\n') line[n - 1] = '\0';
    int id_ok = 0;
    long id = parse_id(line, &id_ok);
    char *wav = parse_string(line, "\"wav\"");
    if (!id_ok || !wav) {
      printf("{\"id\":%ld,\"error\":\"cannot parse request (need integer id and wav string)\"}\n", id_ok ? id : -1);
      fflush(stdout);
      free(wav);
      continue;
    }
    char *lang = parse_string(line, "\"language\"");

    float *samples = NULL;
    int32_t nsamples = 0;
    char *err = read_wav(wav, &samples, &nsamples);
    if (err) {
      fputs("{\"id\":", stdout);
      printf("%ld", id);
      fputs(",\"error\":", stdout);
      print_json_string(stdout, err);
      fputs("}\n", stdout);
      fflush(stdout);
      free(err); free(wav); free(lang);
      continue;
    }

    const SherpaOnnxOfflineStream *stream = SherpaOnnxCreateOfflineStream(rec);
    if (!stream) {
      fprintf(stderr, "voxclip-engine-parakeet: SherpaOnnxCreateOfflineStream failed\n");
      return 1;
    }
    if (lang && lang[0]) SherpaOnnxOfflineStreamSetOption(stream, "language", lang);

    SherpaOnnxAcceptWaveformOffline(stream, SAMPLE_RATE, samples, nsamples);
    double d0 = now_sec();
    SherpaOnnxDecodeOfflineStream(rec, stream);
    double dt = now_sec() - d0;
    const SherpaOnnxOfflineRecognizerResult *result = SherpaOnnxGetOfflineStreamResult(stream);
    const char *text = result->text ? result->text : "";
    double dur = (double)nsamples / SAMPLE_RATE;
    double rtf = dur > 0 ? dt / dur : 0;

    fputs("{\"id\":", stdout);
    printf("%ld", id);
    fputs(",\"text\":", stdout);
    print_json_string(stdout, text);
    printf(",\"rtf\":%.3f", rtf);
    /* tokens + timestamps: required by the app when a left context was sent
     * (the app keeps only tokens past the context zone) */
    fputs(",\"tokens\":[", stdout);
    for (int32_t i = 0; i < result->count; i++) {
      if (i) fputc(',', stdout);
      print_json_string(stdout, result->tokens_arr[i] ? result->tokens_arr[i] : "");
    }
    fputs("],\"timestamps\":[", stdout);
    for (int32_t i = 0; i < result->count; i++) {
      if (i) fputc(',', stdout);
      printf("%.2f", result->timestamps ? result->timestamps[i] : -1.0);
    }
    fputs("]}\n", stdout);
    fflush(stdout);

    SherpaOnnxDestroyOfflineRecognizerResult(result);
    SherpaOnnxDestroyOfflineStream(stream);
    free(samples); free(wav); free(lang);
  }
  free(line);
  SherpaOnnxDestroyOfflineRecognizer(rec);
  return 0;
}
