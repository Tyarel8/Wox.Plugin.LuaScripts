.PHONY: help test build package clean install install-local

DIST_DIR := dist
STAGING := dist-staging
PACKAGE := wox.plugin.luascripts.wox
POWERSHELL := powershell -NoProfile -ExecutionPolicy Bypass -Command
PNPM := pnpm

help:
	@echo "Available commands:"
	@echo "  make test     - Build and run the harness test"
	@echo "  make build    - Build the Node bundle into $(DIST_DIR)"
	@echo "  make package  - Build and package $(PACKAGE)"
	@echo "  make install-local - Package, swap into ~/.wox plugins, restart Wox"
	@echo "  make clean    - Clean build artifacts"

install:
	$(PNPM) install --frozen-lockfile

build: install
	$(PNPM) exec ncc build src/index.ts -o $(STAGING)
ifeq ($(OS),Windows_NT)
	$(POWERSHELL) "if (Test-Path '$(DIST_DIR)') { Remove-Item -Recurse -Force '$(DIST_DIR)' }; New-Item -ItemType Directory -Force -Path '$(DIST_DIR)\images', '$(DIST_DIR)\examples' | Out-Null; if (Test-Path '$(STAGING)\index.js') { Copy-Item '$(STAGING)\index.js' '$(DIST_DIR)\index.js' } else { Copy-Item '$(STAGING)\index.cjs' '$(DIST_DIR)\index.js' }; Copy-Item 'node_modules\wasmoon\dist\glue.wasm' -Destination '$(DIST_DIR)\glue.wasm'; Copy-Item 'src\prelude.lua' -Destination '$(DIST_DIR)\prelude.lua'; Copy-Item 'plugin.json' -Destination '$(DIST_DIR)\plugin.json'; Copy-Item 'images\*' -Destination '$(DIST_DIR)\images\' -Recurse; Copy-Item 'examples\*' -Destination '$(DIST_DIR)\examples\' -Recurse"
else
	rm -rf $(DIST_DIR)
	mkdir -p $(DIST_DIR)/images $(DIST_DIR)/examples
	if [ -f $(STAGING)/index.js ]; then cp $(STAGING)/index.js $(DIST_DIR)/index.js; else cp $(STAGING)/index.cjs $(DIST_DIR)/index.js; fi
	cp node_modules/wasmoon/dist/glue.wasm $(DIST_DIR)/glue.wasm
	cp src/prelude.lua $(DIST_DIR)/prelude.lua
	cp plugin.json $(DIST_DIR)/plugin.json
	cp -R images/* $(DIST_DIR)/images/
	cp -R examples/* $(DIST_DIR)/examples/
endif

package: build
ifeq ($(OS),Windows_NT)
	$(POWERSHELL) "if (Test-Path 'wox.plugin.luascripts.zip') { Remove-Item -Force 'wox.plugin.luascripts.zip' }; if (Test-Path '$(PACKAGE)') { Remove-Item -Force '$(PACKAGE)' }; Compress-Archive -Path '$(DIST_DIR)\*' -DestinationPath 'wox.plugin.luascripts.zip'; Move-Item 'wox.plugin.luascripts.zip' '$(PACKAGE)'"
	$(POWERSHELL) "if (Test-Path '$(DIST_DIR)') { Remove-Item -Recurse -Force '$(DIST_DIR)' }"
else
	rm -f $(PACKAGE)
	cd $(DIST_DIR) && zip -r ../$(PACKAGE) .
	rm -rf $(DIST_DIR)
endif

install-local: package
ifeq ($(OS),Windows_NT)
	powershell -NoProfile -ExecutionPolicy Bypass -File install-local.ps1
else
	@echo "install-local is Windows-only; sideload $(PACKAGE) in Wox instead"
endif

test: build
	node tests/harness.mjs

clean:
ifeq ($(OS),Windows_NT)
	$(POWERSHELL) "foreach ($$path in @('$(DIST_DIR)', '$(STAGING)', '$(PACKAGE)')) { if (Test-Path $$path) { Remove-Item -Recurse -Force $$path } }"
else
	rm -rf $(DIST_DIR) $(STAGING) $(PACKAGE)
endif
