# voxclip — build options (zontalk convention: targets echo their commands)

APP      := voxclip
PREFIX   ?= $(HOME)/.local
DATA_DIR  = $(PREFIX)/share/$(APP)
BIN       = bin
ENGINE    = $(BIN)/voxclip-engine
WHISPER   = engines/whisper.cpp

.DEFAULT_GOAL := help

.PHONY: help engine test client run install clean

help: ## list targets
	@grep -E '^[a-zA-Z_-]+:.*?##' $(MAKEFILE_LIST) | awk -F':.*?## ' '{printf "  %-12s %s\n", $$1, $$2}'

engine: ## build whisper.cpp + the C JSONL wrapper -> bin/voxclip-engine
	@echo "== engine: whisper.cpp + voxclip wrapper"
	@test -f $(ENGINE) || { test -d $(WHISPER) || git clone https://github.com/ggml-org/whisper.cpp $(WHISPER); \
	  cmake -S $(WHISPER) -B $(WHISPER)/build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF && \
	  cmake --build $(WHISPER)/build --config Release -j $(shell nproc); }
	@test -f src/engine-wrapper.c || { echo "ERROR: src/engine-wrapper.c missing (spec phase)"; exit 1; }
	cc -O2 -Wall -Wextra -I$(WHISPER)/include src/engine-wrapper.c $(WHISPER)/build/libwhisper.a -lm -o $(ENGINE)
	@echo "== engine: $(ENGINE)"

test: ## contract fixture test (fixed WAV against pinned model -> known text)
	@echo "== test: engine contract fixture"
	@test -x scripts/test-contract.sh || { echo "ERROR: scripts/test-contract.sh missing (spec phase)"; exit 1; }
	scripts/test-contract.sh

client: ## install the hotkey client script -> ~/.local/bin/voxclip
	@echo "== client: ~/.local/bin/voxclip"
	@test -f src/client.js || { echo "ERROR: src/client.js missing (spec phase)"; exit 1; }
	install -Dm755 src/client.js $(PREFIX)/bin/$(APP)

run: ## run the resident app (gjs src/app.js)
	@echo "== run: gjs src/app.js"
	@test -f src/app.js || { echo "ERROR: src/app.js missing (spec phase)"; exit 1; }
	gjs src/app.js

install: ## autostart .desktop + data dirs + Cinnamon shortcut instructions
	@echo "== install: autostart + dirs"
	install -d $(DATA_DIR)/models $(DATA_DIR)/tmp
	@test -f $(APP).desktop || { echo "ERROR: $(APP).desktop missing (spec phase)"; exit 1; }
	install -Dm644 $(APP).desktop $(PREFIX)/.config/autostart/$(APP).desktop
	@echo "Bind the hotkey yourself: Cinnamon Settings > Keyboard > Shortcuts > Custom: 'voxclip toggle'"

clean: ## remove build artifacts
	rm -rf $(BIN) $(WHISPER)/build
