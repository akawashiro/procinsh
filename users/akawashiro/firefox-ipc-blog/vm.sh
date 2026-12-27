#!/bin/bash
set -eu
cd "$(dirname "$0")"
umask 077
mkdir -p work
mkdir work/firefox-vm
cd work/firefox-vm
url=https://cloud-images.ubuntu.com/releases/26.04/release
curl -fLO "$url/SHA256SUMS"
curl -fLO "$url/SHA256SUMS.gpg"
curl -fL "$url/ubuntu-26.04-server-cloudimg-amd64.img" -o base.img
gpgv --keyring /usr/share/keyrings/ubuntu-cloudimage-keyring.gpg SHA256SUMS.gpg SHA256SUMS
awk '/ubuntu-26.04-server-cloudimg-amd64.img$/ {print $1," base.img"}' SHA256SUMS | sha256sum -c
ssh-keygen -t ed25519 -N '' -f key
echo 'instance-id: firefox425' >meta-data
cat >user-data <<CLOUD
#cloud-config
ssh_authorized_keys:
  - $(cat key.pub)
CLOUD
cloud-localds seed.img user-data meta-data
qemu-img create -f qcow2 -b base.img -F qcow2 guest.qcow2 32G
exec qemu-system-x86_64 -enable-kvm -cpu host -smp 4 -m 6G \
    -drive file=guest.qcow2,if=virtio,format=qcow2,discard=unmap \
    -drive file=seed.img,if=virtio,format=raw,readonly=on \
    -nic user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:22425-:22 \
    -display none -serial file:console.log -monitor none -daemonize -pidfile vm.pid
