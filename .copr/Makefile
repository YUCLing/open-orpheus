.ONESHELL:
.PHONY: srpm

srpm:
	# Copr checks the repository out without submodules.
	git submodule update --init --recursive
	# This phase only runs the packaging CLI and has network. Cargo is a host
	# tool: the source package vendors its crates, while the Rust toolchain in
	# the archive is installed later, when the chroot builds.
	dnf -y install git tar curl cargo
	# Node/pnpm are needed only to run the packaging CLI.
	curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.4/install.sh | bash
	. "$$HOME/.nvm/nvm.sh"
	nvm install 24
	corepack enable
	corepack install
	pnpm install --frozen-lockfile --ignore-scripts
	# Resolution, fetch, and vendor materialization happen inside this command.
	# The SRPM embeds both architectures; each Copr chroot builds offline.
	pnpm packaging source --intent srpm --toolchain vendor
	find out/make/srpm -name '*.src.rpm' -exec cp {} $(outdir)/ \;
