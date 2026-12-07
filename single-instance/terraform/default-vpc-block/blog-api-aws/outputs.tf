output "api_url" {
  description = "Public URL of the API."
  value       = local.api_url
}

output "elastic_ip" {
  description = "The fixed public IP of the server. Add it to the MongoDB Atlas Network Access list (as x.x.x.x/32)."
  value       = aws_eip.app.public_ip
}

output "instance_id" {
  description = "ID of the EC2 instance."
  value       = aws_instance.app.id
}

output "default_vpc_id" {
  description = "ID of the default VPC the server lives in."
  value       = data.aws_vpc.default.id
}

output "subnet_id" {
  description = "The default (public) subnet the server was placed in."
  value       = local.subnet_id
}

output "deployed_ref" {
  description = "The Git repository and reference the server clones at boot."
  value       = "${var.repo_url} @ ${var.repo_ref}"
}

output "boot_log_command" {
  description = "Command that prints the instance's boot log (the output of the user data script)."
  value       = "aws ec2 get-console-output --instance-id ${aws_instance.app.id} --latest --output text --region ${var.aws_region}"
}

output "ssh_command" {
  description = "How to get a shell on the server."
  value       = var.ssh_cidr == "" ? "SSH is closed. Set ssh_cidr to your IP (for example 203.0.113.7/32), run terraform apply, then use this output again." : "aws ec2-instance-connect ssh --instance-id ${aws_instance.app.id} --os-user ubuntu --region ${var.aws_region}"
}

output "load_test_command" {
  description = "autocannon command that burns CPU on the server through the /load endpoint."
  value       = "npx autocannon -c 10 -d 120 -t 30 \"${local.api_url}/load?ms=100\""
}
