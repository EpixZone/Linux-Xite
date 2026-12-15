/* Single position-independent segment. No dynamic loader or relocations. */
SECTIONS {
  . = 0;
  .text : { *(.text.start) *(.text*) *(.rodata*) }
  /DISCARD/ : { *(.comment) *(.riscv.attributes) }
}
