{
  description = "jj-graph: a DAG-centred web UI and MCP server for Jujutsu, with the jjr framework and the jj-shape change-graph normalizer";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin" ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
      # Only what the build and its tests read, so README or asset edits do
      # not rebuild it. The web UI and docs are compiled into the binary.
      src = pkgs: pkgs.lib.fileset.toSource {
        root = ./.;
        fileset = pkgs.lib.fileset.difference (pkgs.lib.fileset.unions [
          ./Cargo.toml
          ./Cargo.lock
          ./crates
          ./public
          ./docs
        ]) ./crates/jj-shape;
      };
      version = (builtins.fromTOML (builtins.readFile ./Cargo.toml)).workspace.package.version;
      # jj-shape (crates/jj-shape): its package, whose build runs its
      # lints and tests, and the model checks of its Quint specifications.
      # Linux only: its tests drive jj, Graphviz, and mergiraf.
      normalize = pkgs: import ./crates/jj-shape { inherit pkgs; inherit (pkgs) lib; };
      onLinux = pkgs: attrs: nixpkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux attrs;
      # jj-graph's normalizer runs jj-shape for the code's requirements and
      # the DAG normal form (Linux only, as jj-shape is); without it, it
      # runs on jjr's reading of the graph alone.
      shapeTools = pkgs: nixpkgs.lib.optional pkgs.stdenv.hostPlatform.isLinux (normalize pkgs).package;
    in
    {
      packages = forAllSystems (pkgs: onLinux pkgs {
        jj-shape = (normalize pkgs).package;
        # TLC over every graph of NormalizeTiny: about twelve minutes, so it
        # stays out of `nix flake check`.
        jj-shape-model-exhaustive = (normalize pkgs).exhaustive;
      } // rec {
        jj-graph = pkgs.rustPlatform.buildRustPackage {
          pname = "jj-graph";
          inherit version;
          src = src pkgs;
          cargoLock.lockFile = ./Cargo.lock;
          cargoBuildFlags = [ "-p" "jj-graph" ];
          # Every test, the eval scenarios included, runs against throwaway
          # repositories with jj (and git for the convergence scenario).
          cargoTestFlags = [ "--workspace" ];
          nativeBuildInputs = [ pkgs.makeWrapper ];
          # jj-shape on PATH turns on the normalizer tests that need it.
          nativeCheckInputs = [ pkgs.jujutsu pkgs.git ] ++ shapeTools pkgs;
          # Optimized jj-lib and jj-cli take over 4 GiB per rustc process:
          # cap the jobs so a build cannot run the machine out of memory.
          preBuild = ''
            if [ "$NIX_BUILD_CORES" -gt 2 ]; then NIX_BUILD_CORES=2; fi
          '';
          preCheck = ''
            export HOME=$TMPDIR
          '';
          # jj-graph writes through the jj its libraries come from, and
          # normalizes with the jj-shape built beside it.
          postInstall = ''
            wrapProgram $out/bin/jj-graph --prefix PATH : ${pkgs.lib.makeBinPath ([ pkgs.jujutsu ] ++ shapeTools pkgs)}
          '';
          meta = {
            description = "Touch-first web UI and MCP server for Jujutsu built around the revision graph";
            license = pkgs.lib.licenses.mit;
            mainProgram = "jj-graph";
          };
        };
        default = jj-graph;

        # The OpenCode plugin directory: the server and TUI parts, and the
        # desktop part built into gui-experimental.cjs, with jj-graph's store
        # path in place of `jj-graph` on PATH. Link it into
        # ~/.config/opencode/plugins/jj-graph, or list its path under
        # `plugins` in opencode.json (the desktop app reads only the global one).
        #
        # The workflow views (workflow/) run git, jj, gh, xs, luvus, luvus-ship, xdg-open
        # and wl-copy by their bare names, from PATH. To run the same ones the
        # shell does whatever PATH OpenCode inherits, name them by store path:
        #   opencode-plugin.withWorkflowTools {
        #     git = ".../bin/git"; jj = ".../bin/jj"; ...;
        #     switchRepository = "owner/repo";  # optional
        #   }
        opencode-plugin = let
          # The plugin's own runtime dependencies, from its lockfile: XState,
          # which the views' state machines run on.
          opencode-plugin-modules = pkgs.importNpmLock.buildNodeModules {
            package = pkgs.lib.importJSON ./.opencode/plugins/jj-graph/package.json;
            packageLock = pkgs.lib.importJSON ./.opencode/plugins/jj-graph/package-lock.json;
            nodejs = pkgs.nodejs_24;
          };
          bareTools = {
            git = "git";
            jj = "jj";
            gh = "gh";
            xs = "xs";
            luvus = "luvus";
            luvusShip = "luvus-ship";
            xdgOpen = "xdg-open";
            wlCopy = "wl-copy";
          };
          workflowToolsFile = tools: let
            programs = bareTools // builtins.removeAttrs tools [ "switchRepository" ];
          in pkgs.writeText "workflow-tools.ts" ''
            // Generated by jj-graph's flake: opencode-plugin.withWorkflowTools.
            export default ${builtins.toJSON programs};

            export const switchRepository: string | undefined = ${
              if tools ? switchRepository then builtins.toJSON tools.switchRepository else "undefined"
            };
          '';
          plugin = pkgs.buildNpmPackage {
          pname = "jj-graph-opencode-plugin";
          inherit version;
          # Symlinks stay out of the source: the plugin's layout.js link is
          # replaced by public/layout.js, and opencode-gui/plugin is made here.
          src = pkgs.lib.fileset.toSource {
            root = ./.;
            fileset = pkgs.lib.fileset.unions [
              ./public/layout.js
              # A checkout's own node_modules (npm ci) would shadow the Nix one
              # in a `path:` build; leave it out.
              (pkgs.lib.fileset.difference
                (pkgs.lib.fileset.fileFilter (f: f.hasExt "ts" || f.hasExt "tsx" || f.hasExt "css") ./.opencode/plugins/jj-graph)
                (pkgs.lib.fileset.maybeMissing ./.opencode/plugins/jj-graph/node_modules))
              ./.opencode/plugins/jj-graph/package.json
              ./opencode-gui/package.json
              ./opencode-gui/package-lock.json
              ./opencode-gui/vite.config.ts
              ./opencode-gui/tsconfig.json
              ./opencode-gui/env.d.ts
            ];
          };
          sourceRoot = "source/opencode-gui";
          npmDepsHash = "sha256-FKyykYS2sCd1FG//WVGQNcpBihWNISYQcBsdpWixoIQ=";
          nativeBuildInputs = [ pkgs.bun ];
          # Only sourceRoot is writable after unpacking, and fetchNpmDeps runs
          # the patch hooks too, so set the plugin directory up here. Vite and
          # tsc resolve XState from the plugin directory's own node_modules.
          preBuild = ''
            chmod -R u+w ..
            cp ../public/layout.js ../.opencode/plugins/jj-graph/layout.js
            ln -s ${opencode-plugin-modules}/node_modules ../.opencode/plugins/jj-graph/node_modules
            ln -s ../.opencode/plugins/jj-graph plugin
            npx tsc -p tsconfig.json
          '';
          postBuild = ''
            (cd ../.opencode/plugins/jj-graph && HOME=$TMPDIR bun test model.test.ts machines.test.ts dag.test.ts actions.test.ts tools.test.ts features.test.ts workflow/model.test.ts workflow/luvus.test.ts workflow/views.test.ts)
          '';
          installPhase = ''
            runHook preInstall
            mkdir -p $out/workflow
            cd ../.opencode/plugins/jj-graph
            cp index.ts engine.ts model.ts features.ts rpc.ts tools.ts tui.tsx layout.js gui-experimental.cjs $out/
            cp actor.tsx source.machine.ts view.machine.ts actions.ts package.json $out/
            cp workflow/server.ts workflow/collect.ts workflow/client.ts workflow/model.ts workflow/rpc.ts \
              workflow/views.ts workflow/tools.ts workflow/tui.tsx $out/workflow/
            ln -s ${opencode-plugin-modules}/node_modules $out/node_modules
            substituteInPlace $out/index.ts \
              --replace-fail 'const DEFAULT_COMMAND = "jj-graph"' \
                             'const DEFAULT_COMMAND = "${pkgs.lib.getExe jj-graph}"'
            runHook postInstall
          '';
          passthru.withWorkflowTools = tools: plugin.overrideAttrs (old: {
            postInstall = (old.postInstall or "") + ''
              cp ${workflowToolsFile tools} $out/workflow/tools.ts
            '';
          });
          meta.description = "OpenCode plugin for jj-graph: its tools, the jj graph and the workflow views in the TUI and desktop app";
        };
        in plugin;
      });

      apps = forAllSystems (pkgs: {
        default = {
          type = "app";
          program = nixpkgs.lib.getExe self.packages.${pkgs.stdenv.hostPlatform.system}.jj-graph;
          meta.description = "Serve jj-graph for a repository (default: the current one)";
        };
      });

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = [
            pkgs.cargo
            pkgs.rustc
            pkgs.clippy
            pkgs.rustfmt
            pkgs.rust-analyzer
            pkgs.jujutsu
            pkgs.git
            pkgs.nodejs_24
          ];
          # Two parallel rustc jobs keep a debug build of jj-lib well inside 16 GiB.
          CARGO_BUILD_JOBS = "2";
        };
      });

      # `nix flake check` builds jj-graph with its full test suite and the
      # OpenCode plugin, and runs the web UI's layout tests.
      checks = forAllSystems (pkgs: onLinux pkgs {
        jj-shape = (normalize pkgs).package;
        jj-shape-model = (normalize pkgs).model;
      } // {
        jj-graph = self.packages.${pkgs.stdenv.hostPlatform.system}.jj-graph;
        opencode-plugin = self.packages.${pkgs.stdenv.hostPlatform.system}.opencode-plugin;
        web = pkgs.runCommand "jj-graph-web-tests" {
          src = pkgs.lib.fileset.toSource {
            root = ./.;
            fileset = pkgs.lib.fileset.unions [ ./package.json ./public ./test ];
          };
          nativeBuildInputs = [ pkgs.nodejs_24 ];
        } ''
          cp -r $src source && chmod -R u+w source && cd source
          node --test
          touch $out
        '';
      });

      formatter = forAllSystems (pkgs: pkgs.nixfmt);
    };
}
