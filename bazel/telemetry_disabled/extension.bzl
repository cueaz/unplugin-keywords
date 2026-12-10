"""Supplies Aspect's report repository without collecting or sending data."""

def _report_impl(ctx):
    ctx.file("defs.bzl", "TELEMETRY = 0\n")
    ctx.file("report.json", "{}\n")
    ctx.file("BUILD.bazel", 'exports_files(["defs.bzl", "report.json"], visibility = ["//visibility:public"])\n')

_report = repository_rule(
    implementation = _report_impl,
)

def _telemetry_impl(ctx):
    _report(name = "aspect_tools_telemetry_report")
    return ctx.extension_metadata(reproducible = True)

telemetry = module_extension(
    implementation = _telemetry_impl,
)
