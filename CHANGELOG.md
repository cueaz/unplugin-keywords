# Changelog

## [3.1.1](https://github.com/cueaz/unplugin-keywords/compare/v3.1.0...v3.1.1) (2027-01-02)


### Bug Fixes

* **ci:** ignore packaging-only pnpmfile during dependency installation ([6a057ba](https://github.com/cueaz/unplugin-keywords/commit/6a057bad80298b948055df6834ff6758f20d74e1))

## [3.1.0](https://github.com/cueaz/unplugin-keywords/compare/v3.0.0...v3.1.0) (2026-12-27)


### Features

* preserve keyword types in Bun typed bundles and AOT builds ([1ffdf2a](https://github.com/cueaz/unplugin-keywords/commit/1ffdf2ae8028da93900e95edb5b196309208337a))


### Bug Fixes

* preserve keyword types in direct Bun AOT without scanning dependencies ([10b8ee1](https://github.com/cueaz/unplugin-keywords/commit/10b8ee18fb04842a730780651aafe5f2f87bcfc6))
* reconcile keyword declarations and reuse analysis across watch builds ([52d6543](https://github.com/cueaz/unplugin-keywords/commit/52d6543465f1021fb81986a6eb83cfb838a5f3d8))

## [3.0.0](https://github.com/cueaz/unplugin-keywords/compare/v2.18.0...v3.0.0) (2026-12-21)


### ⚠ BREAKING CHANGES

* Public tokens now use nine characters. Upgrade producers and consumers together and migrate persisted keys. The esbuild, Farm, and Unloader adapters are removed. See MIGRATION.md for runtime requirements, declaration generation, and the new map format.

### Features

* add bazel integration and harden keyword builds ([#206](https://github.com/cueaz/unplugin-keywords/issues/206)) ([3aaa78f](https://github.com/cueaz/unplugin-keywords/commit/3aaa78f800d42d13791e94b97db02b62a84dccf2))

## [2.18.0](https://github.com/cueaz/unplugin-keywords/compare/v2.17.1...v2.18.0) (2026-07-22)


### Features

* export keyword mappings optionally ([61cd916](https://github.com/cueaz/unplugin-keywords/commit/61cd916c410a613dcf4e1eb6f0e01c0e0ff5a269))

## [2.17.1](https://github.com/cueaz/unplugin-keywords/compare/v2.17.0...v2.17.1) (2026-07-22)


### Bug Fixes

* force patch release ([3ba946a](https://github.com/cueaz/unplugin-keywords/commit/3ba946a750f1c76c914064a98fad74ca3414ee57))

## [2.17.0](https://github.com/cueaz/unplugin-keywords/compare/v2.16.4...v2.17.0) (2026-06-04)


### Features

* allow non null assertion and shuffle counter by position ([5c55451](https://github.com/cueaz/unplugin-keywords/commit/5c554519f697a48122aaeebc8a795d0709518efe))

## [2.16.4](https://github.com/cueaz/unplugin-keywords/compare/v2.16.3...v2.16.4) (2026-06-03)


### Bug Fixes

* add dummy default to cli package.json exports ([94fc936](https://github.com/cueaz/unplugin-keywords/commit/94fc93636dcfde529f20473f80d688073b5772d0))

## [2.16.3](https://github.com/cueaz/unplugin-keywords/compare/v2.16.2...v2.16.3) (2026-06-03)


### Bug Fixes

* force patch release ([20365b4](https://github.com/cueaz/unplugin-keywords/commit/20365b4c6786811370b80a796cc651d5987b109d))

## [2.16.2](https://github.com/cueaz/unplugin-keywords/compare/v2.16.1...v2.16.2) (2026-06-01)


### Miscellaneous Chores

* disable sourcemap ([89bf28d](https://github.com/cueaz/unplugin-keywords/commit/89bf28d2d046299730e030664602e5e8e00b3580))

## [2.16.1](https://github.com/cueaz/unplugin-keywords/compare/v2.16.0...v2.16.1) (2026-06-01)


### Miscellaneous Chores

* cleanup package.json ([cd33f49](https://github.com/cueaz/unplugin-keywords/commit/cd33f499d4faf56b88836d478ff59a2704572c13))

## [2.16.0](https://github.com/cueaz/unplugin-keywords/compare/v2.15.0...v2.16.0) (2026-05-30)


### Features

* improve design for library mode ([243f3fa](https://github.com/cueaz/unplugin-keywords/commit/243f3fa2f4d29687c67f3454313c7faff5ce741e))

## [2.15.0](https://github.com/cueaz/unplugin-keywords/compare/v2.14.0...v2.15.0) (2026-05-29)


### Features

* statically evaluate strings ([1581ac2](https://github.com/cueaz/unplugin-keywords/commit/1581ac2909ca54fe692224e404d5d150e9b69770))

## [2.14.0](https://github.com/cueaz/unplugin-keywords/compare/v2.13.1...v2.14.0) (2026-05-25)


### Features

* wip support for svelte ([4a47ba3](https://github.com/cueaz/unplugin-keywords/commit/4a47ba3b28491aa72259a16b29ee373d0a2f2cd5))

## [2.13.1](https://github.com/cueaz/unplugin-keywords/compare/v2.13.0...v2.13.1) (2026-05-25)


### Bug Fixes

* only parse jsx when necessary ([d548768](https://github.com/cueaz/unplugin-keywords/commit/d54876823444547a6cd8d26aebb2fb37c4c467f1))

## [2.13.0](https://github.com/cueaz/unplugin-keywords/compare/v2.12.0...v2.13.0) (2026-05-25)


### Features

* add support for raw keywords ([4337d18](https://github.com/cueaz/unplugin-keywords/commit/4337d1813210f37cdeaf13f888703d629c75aa60))

## [2.12.0](https://github.com/cueaz/unplugin-keywords/compare/v2.11.2...v2.12.0) (2026-05-23)


### Features

* route to internal module ([34de21a](https://github.com/cueaz/unplugin-keywords/commit/34de21adeff6d53d14395cdfb71f18e8b39e5fa4))

## [2.11.2](https://github.com/cueaz/unplugin-keywords/compare/v2.11.1...v2.11.2) (2026-05-22)


### Documentation

* update readmes ([d8b464a](https://github.com/cueaz/unplugin-keywords/commit/d8b464ad12c688b2df9558bbd377eaabb812af90))

## [2.11.1](https://github.com/cueaz/unplugin-keywords/compare/v2.11.0...v2.11.1) (2026-05-22)


### Miscellaneous Chores

* cleanup ([8ecdfe6](https://github.com/cueaz/unplugin-keywords/commit/8ecdfe68fb766af5e0d66face35d554b4bcfaa63))

## [2.11.0](https://github.com/cueaz/unplugin-keywords/compare/v2.10.1...v2.11.0) (2026-05-22)


### Features

* use shorter identifier names with blacklist ([45595aa](https://github.com/cueaz/unplugin-keywords/commit/45595aa4a7af07660b96beaccb3784c2fb7b0ff7))

## [2.10.1](https://github.com/cueaz/unplugin-keywords/compare/v2.10.0...v2.10.1) (2026-05-22)


### Miscellaneous Chores

* minor update ([f1e61e6](https://github.com/cueaz/unplugin-keywords/commit/f1e61e6e053ed59d825288b153aabb1926553316))

## [2.10.0](https://github.com/cueaz/unplugin-keywords/compare/v2.9.1...v2.10.0) (2026-05-21)


### Features

* use lexical counter by default ([85c4fdc](https://github.com/cueaz/unplugin-keywords/commit/85c4fdc1136c90044954662a9873b8cd8693995a))

## [2.9.1](https://github.com/cueaz/unplugin-keywords/compare/v2.9.0...v2.9.1) (2026-05-21)


### Bug Fixes

* flush background typegen when build ends ([437cf05](https://github.com/cueaz/unplugin-keywords/commit/437cf05ee775cfd761054f4d4f9e1dc9cd8c29f1))

## [2.9.0](https://github.com/cueaz/unplugin-keywords/compare/v2.8.0...v2.9.0) (2026-05-19)


### Features

* migrate to babel 8 ([08653ce](https://github.com/cueaz/unplugin-keywords/commit/08653cea479a3c3b120442e672f3d5101ed3aa12))

## [2.8.0](https://github.com/cueaz/unplugin-keywords/compare/v2.7.2...v2.8.0) (2026-05-19)


### Features

* export plugins for various bundlers ([eabc7aa](https://github.com/cueaz/unplugin-keywords/commit/eabc7aa7e50e5d5589ae3e8a336b3e427f5c7de0))

## [2.7.2](https://github.com/cueaz/unplugin-keywords/compare/v2.7.1...v2.7.2) (2026-05-18)


### Miscellaneous Chores

* minor cleanup ([f6efa91](https://github.com/cueaz/unplugin-keywords/commit/f6efa9111b936b7bce3d2ca435ff376187918dfa))

## [2.7.1](https://github.com/cueaz/unplugin-keywords/compare/v2.7.0...v2.7.1) (2026-05-18)


### Miscellaneous Chores

* minor cleanup ([f1728da](https://github.com/cueaz/unplugin-keywords/commit/f1728dac57368b828db4b7883c672c1502e9facc))

## [2.7.0](https://github.com/cueaz/unplugin-keywords/compare/v2.6.2...v2.7.0) (2026-05-18)


### Features

* make virtual module name compatible with other bundlers ([1a95afe](https://github.com/cueaz/unplugin-keywords/commit/1a95afe0a9d58d9a0c5f2d2aa30edbf9f340be23))

## [2.6.2](https://github.com/cueaz/unplugin-keywords/compare/v2.6.1...v2.6.2) (2026-05-16)


### Miscellaneous Chores

* force release ([ec34b5b](https://github.com/cueaz/unplugin-keywords/commit/ec34b5b773986c0506a08870bb73e6295e6a89a7))

## [2.6.1](https://github.com/cueaz/unplugin-keywords/compare/v2.6.0...v2.6.1) (2026-05-09)


### Miscellaneous Chores

* force release ([a76d35c](https://github.com/cueaz/unplugin-keywords/commit/a76d35cb8da062e083ca703b0b4f1071c8ccf28b))

## [2.6.0](https://github.com/cueaz/unplugin-keywords/compare/v2.5.1...v2.6.0) (2026-05-09)


### Features

* refine lexical counter ([242196b](https://github.com/cueaz/unplugin-keywords/commit/242196b404f49a2234c616cdf89d15116c43bc3f))

## [2.5.1](https://github.com/cueaz/unplugin-keywords/compare/v2.5.0...v2.5.1) (2026-05-08)


### Bug Fixes

* update options doc ([b368319](https://github.com/cueaz/unplugin-keywords/commit/b3683194c26f1625abb51da92ab9a3b29931d7fd))

## [2.5.0](https://github.com/cueaz/unplugin-keywords/compare/v2.4.0...v2.5.0) (2026-05-08)


### Features

* rename lex to local ([b224081](https://github.com/cueaz/unplugin-keywords/commit/b224081fff1c564c98b1dcd28ecb4b35a312aec0))

## [2.4.0](https://github.com/cueaz/unplugin-keywords/compare/v2.3.0...v2.4.0) (2026-05-08)


### Features

* unify exposed apis ([8562b5e](https://github.com/cueaz/unplugin-keywords/commit/8562b5e0092df647ba853b7fea009a9331319feb))
* wip incremental type generation ([8e451df](https://github.com/cueaz/unplugin-keywords/commit/8e451df3d3116fc02be8c8d199ddd56d3ee71655))
* wip lex module ([3ab9ea5](https://github.com/cueaz/unplugin-keywords/commit/3ab9ea53a0e2c9aaf824677001d0ad4601e9143f))


### Bug Fixes

* make hasher more collision-free ([a7f897d](https://github.com/cueaz/unplugin-keywords/commit/a7f897d28eb957e2283ac1ad20a96a09616ced3e))
* use dot separator for url usage ([a91b92c](https://github.com/cueaz/unplugin-keywords/commit/a91b92cafa293036699b32cde8543d37addf0c7d))

## [2.3.0](https://github.com/cueaz/unplugin-keywords/compare/v2.2.1...v2.3.0) (2026-05-06)


### Features

* use unencoded keyword in dev mode for better debuggability ([e0b0090](https://github.com/cueaz/unplugin-keywords/commit/e0b009048e2c2571fe0e972a1cdac8424ccb47ca))

## [2.2.1](https://github.com/cueaz/unplugin-keywords/compare/v2.2.0...v2.2.1) (2026-05-06)


### Miscellaneous Chores

* force release ([c94dcd4](https://github.com/cueaz/unplugin-keywords/commit/c94dcd4d49b896f17e028f256ee2799800420c64))

## [2.2.0](https://github.com/cueaz/unplugin-keywords/compare/v2.1.0...v2.2.0) (2026-05-05)


### Features

* add base files ([562f5ba](https://github.com/cueaz/unplugin-keywords/commit/562f5ba376e3ded2aeef3b85a208743fcb9b8ffe))
* base plugin structure ([2fa27e6](https://github.com/cueaz/unplugin-keywords/commit/2fa27e648a73b2dde13c73faaacee8f020a74655))
* finish transform rework ([da7efef](https://github.com/cueaz/unplugin-keywords/commit/da7efef8845d78af7f85beb314a04f1ed4a7aec5))
* generate types on bundler run ([748fee9](https://github.com/cueaz/unplugin-keywords/commit/748fee914ec85434fa393f33c82f4300969c83e9))
* initial commit ([2b871e9](https://github.com/cueaz/unplugin-keywords/commit/2b871e906bdc7a66fdc77fa1142780a2a13d1aa6))
* make demo work ([0f02345](https://github.com/cueaz/unplugin-keywords/commit/0f0234512b0ec4ac7b943e114e16928292296ffb))
* make typegen silent inside plugin ([c501f54](https://github.com/cueaz/unplugin-keywords/commit/c501f54fda90150060732b61a127feb97fcd7b6a))
* more cli diagnostics ([051f317](https://github.com/cueaz/unplugin-keywords/commit/051f3170eac68deb262ed15fbd2d29349bc897f3))
* re-export options ([68eaed1](https://github.com/cueaz/unplugin-keywords/commit/68eaed1791ad91e0a852284f6d77c6d9fe0692aa))
* transform fast path ([188463f](https://github.com/cueaz/unplugin-keywords/commit/188463fa6d11331ee56a3fc94f41736bd9f5255d))
* unify extract/transform ([dcbb19e](https://github.com/cueaz/unplugin-keywords/commit/dcbb19eefc001565cde00ad671174d4de48220a0))
* use node crypto for hashing ([6e54004](https://github.com/cueaz/unplugin-keywords/commit/6e5400485ca2b83f67528026272539a6a99b938d))
* wip cli ([8e114e9](https://github.com/cueaz/unplugin-keywords/commit/8e114e9b12011512b90c831050b0f1c43f55be79))
* wip demo ([00e8ab5](https://github.com/cueaz/unplugin-keywords/commit/00e8ab50e986c802675b2dd32da8072b4f833e35))
* wip plugin ([294523c](https://github.com/cueaz/unplugin-keywords/commit/294523cde167109beb202a40e1da3c809fc64b16))
* wip porting ([4ea9ea9](https://github.com/cueaz/unplugin-keywords/commit/4ea9ea921f8aa8c93bc7cd620b588e3539beebfe))
* wip porting ([fea6484](https://github.com/cueaz/unplugin-keywords/commit/fea64842c31ce27e82dcf481f0f8d59d2b9b4237))
* wip porting ([a6fbb9e](https://github.com/cueaz/unplugin-keywords/commit/a6fbb9e93ebfb651b41ddd8033f6c47c42a2f56f))
* wip transform rework for exactness ([0500ef9](https://github.com/cueaz/unplugin-keywords/commit/0500ef968e017a283ec17215e499d5472a9fae5b))


### Bug Fixes

* temporary fix on extract/transform ([77b89ce](https://github.com/cueaz/unplugin-keywords/commit/77b89cec4ebebb445917258bb3173e9388bec2eb))
