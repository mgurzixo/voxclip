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
# VERSION is extracted from src/app.js (APP_VERSION) — the single source of truth
VERSION       := $(shell grep -oP "APP_VERSION = '\K[^']+" src/app.js)
DEB_ROOT      = build/deb/voxclip
DEB_USR       = $(DEB_ROOT)/usr/lib/voxclip
DEB_ARCH      := $(shell dpkg --print-architecture 2>/dev/null || echo amd64)

.DEFAULT_GOAL := help

.PHONY: help deps engine model test client run install deb clean distclean

help: ## list targets
	@grep -E '^[a-zA-Z_-]+:.*?##' $(MAKEFILE_LIST) | awk -F':.*?## ' '{printf "  %-12s %s\n", $$1, $$2}'

deps: ## system deps check (gcc, gjs, parec, xdotool, X11 headers); fails loudly if missing
	@echo "== deps"
	@missing=0; for c in gcc gjs parec xdotool; do command -v $$c >/dev/null || { echo "MISSING: $$c"; missing=1; }; done; \
	test -f /usr/include/X11/Xlib.h || { echo "MISSING: X11 headers (libx11-dev) — needed by the hotkey grabber"; missing=1; }; \
	test $$missing -eq 0 && echo "all deps present" || { echo "install missing deps first: sudo apt install gjs xdotool libx11-dev (parec: pipewire-pulse / pulseaudio-utils)"; exit 1; }

$(SHERPA_DIR)/include/c-api.h:
	@echo "== fetching sherpa-onnx v$(SHERPA_VER) (shared lib + C header)"
	mkdir -p cache $(SHERPA_DIR)/include
	test -f cache/$(SHERPA_TARBALL) || curl -sL --retry 2 -o cache/$(SHERPA_TARBALL) "$(SHERPA_URL)"
	tar -xjf cache/$(SHERPA_TARBALL) -C cache/
	cp -r cache/sherpa-onnx-v$(SHERPA_VER)-linux-x64-shared-lib/lib $(SHERPA_DIR)/
	curl -s --retry 2 -o $(SHERPA_DIR)/include/c-api.h "$(SHERPA_HDR)"

engine: $(SHERPA_DIR)/include/c-api.h ## build the Parakeet engine wrapper + hotkey grabber -> bin/
	@echo "== engine: src/engine-parakeet.c"
	mkdir -p $(BIN)
	cc -O2 -Wall -Wextra -I$(SHERPA_DIR)/include src/engine-parakeet.c \
	  -L$(SHERPA_DIR)/lib -lsherpa-onnx-c-api \
	  -Wl,-rpath,'$$ORIGIN/../$(SHERPA_DIR)/lib' -o $(ENGINE)
	@echo "== hotkey: src/hotkey.c (X11 global grab, WM-independent)"
	cc -O2 -Wall -Wextra src/hotkey.c -lX11 -o $(BIN)/voxclip-hotkey
	install -m755 scripts/voxclip-model.sh $(BIN)/voxclip-model
	@echo "== engine: $(ENGINE), hotkey: $(BIN)/voxclip-hotkey, model setup: $(BIN)/voxclip-model"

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
	install -Dm755 $(BIN)/voxclip-hotkey $(DATA_DIR)/bin/voxclip-hotkey
	install -Dm755 $(BIN)/voxclip-model $(DATA_DIR)/bin/voxclip-model
	# XDG user autostart is ~/.config/autostart (NOT ~/.local/.config — the
	# prefix trick lands outside every scanned dir); Exec has no shell, so the
	# dev desktop file's %h placeholder must become a real $HOME path here.
	install -d $(HOME)/.config/autostart
	sed "s|%h|$(HOME)|g" $(APP).desktop > $(HOME)/.config/autostart/$(APP).desktop
	@echo "Hotkey: grabbed automatically (default Ctrl+Esc, config 'hotkey'; \"\" = bind 'voxclip toggle' yourself)"

deb: engine ## build dist/voxclip_<version>_<arch>.deb (apt package; model stays per-user -> voxclip-model)
	@echo "== deb: staging $(DEB_ROOT) (v$(VERSION), $(DEB_ARCH))"
	rm -rf $(DEB_ROOT) dist
	mkdir -p dist $(DEB_ROOT)/DEBIAN $(DEB_ROOT)/usr/bin $(DEB_USR)/bin $(DEB_USR)/lib $(DEB_USR)/src/lib $(DEB_USR)/assets \
	         $(DEB_ROOT)/etc/xdg/autostart $(DEB_ROOT)/usr/share/doc/voxclip
	install -m755 src/client.js $(DEB_ROOT)/usr/bin/voxclip
	install -m755 scripts/voxclip-model.sh $(DEB_ROOT)/usr/bin/voxclip-model
	install -m644 src/app.js $(DEB_USR)/src/app.js
	install -m644 src/lib/core.js $(DEB_USR)/src/lib/core.js
	install -m644 assets/*.svg $(DEB_USR)/assets/
	install -m644 README.md LICENSE doc/USAGE.md doc/spec-voxclip.md $(DEB_ROOT)/usr/share/doc/voxclip/
	install -m644 packaging/voxclip.desktop $(DEB_ROOT)/etc/xdg/autostart/voxclip.desktop
	install -m644 packaging/copyright $(DEB_ROOT)/usr/share/doc/voxclip/copyright
	cp -a $(SHERPA_DIR)/lib/. $(DEB_USR)/lib/
	# deb layout: the sherpa libs sit next to bin/ under lib/, so the rpath differs from the dev tree
	cc -O2 -Wall -Wextra -I$(SHERPA_DIR)/include src/engine-parakeet.c \
	  -L$(SHERPA_DIR)/lib -lsherpa-onnx-c-api -Wl,-rpath,'$$ORIGIN/../lib' -o $(DEB_USR)/bin/voxclip-engine-parakeet
	cc -O2 -Wall -Wextra src/hotkey.c -lX11 -o $(DEB_USR)/bin/voxclip-hotkey
	install -m755 scripts/voxclip-model.sh $(DEB_USR)/bin/voxclip-model
	sed -e 's/@VERSION@/$(VERSION)/' -e 's/@ARCH@/$(DEB_ARCH)/' packaging/control.in > $(DEB_ROOT)/DEBIAN/control
	chmod 755 $(DEB_USR)/bin/voxclip-engine-parakeet
	dpkg-deb --build --root-owner-group $(DEB_ROOT) dist/voxclip_$(VERSION)_$(DEB_ARCH).deb
	@echo "== deb: dist/voxclip_$(VERSION)_$(DEB_ARCH).deb"
	@echo "   install: sudo apt install ./dist/voxclip_$(VERSION)_$(DEB_ARCH).deb   then: voxclip-model"

clean: ## remove build artifacts (bin/, vendored sherpa-onnx)
	rm -rf $(BIN) $(SHERPA_DIR) $(DEB_ROOT)

distclean: clean ## also remove downloaded tarballs
	rm -rf cache dist
