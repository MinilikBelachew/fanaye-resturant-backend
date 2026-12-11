import { ApiProperty } from '@nestjs/swagger';

export class ActiveWaiterColleagueDto {
  @ApiProperty()
  membershipId: string;

  @ApiProperty()
  displayName: string;

  @ApiProperty()
  shiftSessionId: string;
}

export class ActiveWaiterColleaguesResponseDto {
  @ApiProperty({ type: [ActiveWaiterColleagueDto] })
  data: ActiveWaiterColleagueDto[];
}
