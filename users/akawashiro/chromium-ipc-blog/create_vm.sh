#!/bin/bash
# create_vm.sh
set -eu
cd "$(dirname "$0")"
umask 077
mkdir -p work/chromium-vm
cd work/chromium-vm
if [ -e guest.qcow2 ] || [ -e key ] || [ -e vm.pid ]; then
    echo "Run destroy_vm.sh before creating another VM" >&2
    exit 1
fi
url=https://cloud-images.ubuntu.com/releases/26.04/release
if [ ! -f base.img ]; then
    curl -fLO "$url/SHA256SUMS"
    curl -fLO "$url/SHA256SUMS.gpg"
    gpgv --keyring /usr/share/keyrings/ubuntu-cloudimage-keyring.gpg SHA256SUMS.gpg SHA256SUMS
    curl -fL "$url/ubuntu-26.04-server-cloudimg-amd64.img" -o base.img.part
    awk '/ubuntu-26.04-server-cloudimg-amd64.img$/ {print $1," base.img.part"}' SHA256SUMS | sha256sum -c
    mv base.img.part base.img
fi
ssh-keygen -t ed25519 -N '' -f key
echo 'instance-id: chromium426' >meta-data
cat >user-data <<CLOUD
#cloud-config
ssh_authorized_keys:
  - $(cat key.pub)
CLOUD
cloud-localds seed.img user-data meta-data
qemu-img create -f qcow2 -b base.img -F qcow2 guest.qcow2 32G
qemu-system-x86_64 -enable-kvm -cpu host -smp 4 -m 6G \
    -drive file=guest.qcow2,if=virtio,format=qcow2,discard=unmap \
    -drive file=seed.img,if=virtio,format=raw,readonly=on \
    -nic user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:22426-:22 \
    -display none -serial file:console.log -monitor none -daemonize -pidfile vm.pid
cd ../..
until ./exec_on_guest.sh true 2>/dev/null; do
    echo "Waiting for SSH..."
    sleep 2
done
echo "VM launched. SSH is ready."
