"""Link the adapters distributed in this Bazel module into node_modules."""

load("@aspect_rules_js//npm:defs.bzl", "npm_link_package")
load(":version.bzl", "VERSION")

def npm_link_unplugin_keywords():
    """Expose the module's adapters to JS tools in the calling Bazel package."""
    npm_link_package(
        name = "node_modules/unplugin-keywords",
        src = Label("//:adapters"),
        package = "unplugin-keywords",
        version = VERSION,
    )
