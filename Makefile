# Convert the twelve convertible domains (cases 36-48 of poietic-mcp-cases.md)
# into Poietic stock-and-flow models via poietic-mcp.
#
# Each cases/NN-slug.json is a declarative build recipe (stocks, flows,
# auxiliaries, graphical functions, simulation window, expected behavior).
# scripts/build_model.mjs drives the poietic-mcp server over stdio to create
# the design, wire it, validate it, simulate it, and check the expectations.
#
#   make            build + validate + run every domain model
#   make models     same thing
#   make 36-sir     build one case (see `make list`)
#   make report     table of run results from output/*.summary.json
#   make clean      remove models/ and output/
#
# Environment:
#   POIETIC_MCP_SERVER  path to poietic-mcp/dist/index.js
#                       (default: ~/Documents/github/poietic-mcp/dist/index.js)
#   POIETIC_BIN         path to the poietic CLI (default: ~/.swiftpm/bin/poietic)

POIETIC_MCP_SERVER ?= $(HOME)/Documents/github/poietic-mcp/dist/index.js
POIETIC_BIN ?= $(HOME)/.swiftpm/bin/poietic
export POIETIC_MCP_SERVER
export POIETIC_BIN

CASES := $(sort $(basename $(notdir $(wildcard cases/*.json))))
MODELS := $(addprefix models/,$(addsuffix .poietic,$(CASES)))
BUILDER := node scripts/build_model.mjs

.PHONY: all models report list clean $(CASES)

all: models

models: $(MODELS)

# Shorthand: `make 36-sir` builds just that case.
define CASE_TARGET
$(1): models/$(1).poietic
.PHONY: $(1)
endef
$(foreach c,$(CASES),$(eval $(call CASE_TARGET,$(c))))

models/%.poietic: cases/%.json scripts/build_model.mjs scripts/poietic_client.mjs
	$(BUILDER) $<

report:
	@node scripts/report.mjs

list:
	@for c in $(CASES); do echo "$$c"; done

clean:
	rm -rf models output
