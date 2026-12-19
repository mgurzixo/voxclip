# voxclip — build options (zontalk convention: targets echo their commands)

APP           := voxclip
PREFIX        ?= $(HOME)/.local
DATA_DIR      = $(PREFIX)/share/$(APP)
BIN           = bin
ENGINE        = $(BIN)/voxclip-engine-parakeet
SHERPA_VER    := 2.0.4
SHERPA_DIR    = engines/parakeet/sherpa-onnx
SHERPA_TARBALL = sherpa-onnx-v$(SHERPA_VER)-linux-x64-shared-lib.tar.bz2
SHERPA_URL    = https://github.com/k2-fsa/sherpa-onnx/releases/download/v$(SHERPA_VER)/$(SHERPA_TARBALL)
SHERPA_HDR    = https://raw.githubusercontent.com/k2-fsa/sherpa-onnx/v$(SHERPA_VER)/sherpa-onnx/c-api/c-api.h
MODEL_NAME    := sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8
MODEL_URL     = https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/$(MODEL_NAME).tar.bz2
MODEL_DIR     = $(DATA_DIR)/models/$(MODEL_NAME)

.DEFAULT_GOAL := help

.PHONY: help deps engine model test client run install clean distclean

help: ## list targets
	@grep -E '^[a-zA-Z_-]+:.*?##' $(MAKEFILE_LIST) | awk -F':.*?## ' '{printf "  %-12s %s\n", $$1, $$2}'

deps: ## system deps check (gcc, gjs, parec, xdotool); fails loudly if missing
	@echo "== deps"
	@missing=0; for c in gcc gjs parec xdotool; do command -v $$c >/dev/null || { echo "MISSING: $$c"; missing=1; }; done; \
	test $$missing -eq 0 && echo "all deps present" || { echo "install missing deps first: sudo apt install gjs xdotool (parec: pipewire-pulse / pulseaudio-utils)"; exit 1; }

$(SHERPA_DIR)/include/c-api.h:
	@echo "== fetching sherpa-onnx v$(SHERPA_VER) (shared lib + C header)"
	mkdir -p cache $(SHERPA_DIR)/include
	test -f cache/$(SHERPA_TARBALL) || curl -sL --retry 2 -o cache/$(SHERPA_TARBALL) "$(SHERPA_URL)"
	tar -xjf cache/$(SHERPA_TARBALL) -C cache/
	cp -r cache/sherpa-onnx-v$(SHERPA_VER)-linux-x64-shared-lib/lib $(SHERPA_DIR)/
	curl -s --retry 2 -o $(SHERPA_DIR)/include/c-api.h "$(SHERPA_HDR)"

engine: $(SHERPA_DIR)/include/c-api.h ## build the Parakeet engine wrapper -> bin/voxclip-engine-parakeet
	@echo "== engine: src/engine-parakeet.c"
	mkdir -p $(BIN)
	cc -O2 -Wall -Wextra -I$(SHERPA_DIR)/include src/engine-parakeet.c \
	  -L$(SHERPA_DIR)/lib -lsherpa-onnx-c-api \
	  -Wl,-rpath,'$$ORIGIN/../$(SHERPA_DIR)/lib' -o $(ENGINE)
	@echo "== engine: $(ENGINE)"

$(MODEL_DIR)/tokens.txt:
	@echo "== fetching model $(MODEL_NAME) (~488 MB, once)"
	mkdir -p $(DATA_DIR)/models cache
	test -f cache/$(MODEL_NAME).tar.bz2 || curl -sL --retry 2 -o cache/$(MODEL_NAME).tar.bz2 "$(MODEL_URL)"
	tar -xjf cache/$(MODEL_NAME).tar.bz2 -C $(DATA_DIR)/models/

model: $(MODEL_DIR)/tokens.txt ## download + extract the Parakeet model (once)

test: engine model ## engine contract test (spec §12) + core unit tests (node --test)
	@echo "== test: engine contract fixture + core unit tests"
	bash scripts/test-contract.sh
	node --test test/core.test.mjs

client: ## install the hotkey client -> ~/.local/bin/voxclip
	@echo "== client: $(PREFIX)/bin/$(APP)"
	install -Dm755 src/client.js $(PREFIX)/bin/$(APP)

run: ## run the resident app (gjs src/app.js)
	@echo "== run: gjs src/app.js"
	gjs -m src/app.js

install: engine model client ## autostart .desktop + data dirs + hotkey instructions
	@echo "== install: autostart + dirs"
	install -d $(DATA_DIR)/bin $(DATA_DIR)/tmp
	install -Dm755 $(ENGINE) $(DATA_DIR)/bin/voxclip-engine-parakeet
	install -Dm644 $(APP).desktop $(PREFIX)/.config/autostart/$(APP).desktop
	@echo "Bind the hotkey yourself: Cinnamon Settings > Keyboard > Shortcuts > Custom: 'voxclip toggle'"

clean: ## remove build artifacts (bin/, vendored sherpa-onnx)
	rm -rf $(BIN) $(SHERPA_DIR)

distclean: clean ## also remove downloaded tarballs
	rm -rf cache
