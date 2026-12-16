CLANG ?= clang
PYTHON ?= python3
FLAGS := -Oz -Wall -Wextra -Werror -ffreestanding -nostdlib -fuse-ld=lld

.PHONY: all test clean
all: build/linux.wasm build/Image

build:
	mkdir -p $@

build/%.bin: %.c %.h cli.h ping.ld | build
	$(CLANG) $(FLAGS) --target=riscv32 -march=rv32ima -mabi=ilp32 -fpie \
		-Wl,--oformat=binary,--no-relax,-T,ping.ld $< -o $@

build/Image: image.py build/ping.bin build/net.bin build/storage.bin
	$(PYTHON) image.py

build/linux.wasm: machine.c ping.h net.h network.h storage.h build/Image
	$(CLANG) $(FLAGS) -O3 --target=wasm32 -mcpu=mvp -mbulk-memory -msign-ext \
		-fwrapv -fno-strict-aliasing -Wno-unused-parameter -Ibuild \
		-Wl,--strip-all,--no-entry,--export=run,--export-memory machine.c -o $@

test: all
	node smoke.mjs
	node storage-smoke.mjs

clean:
	rm -rf build
